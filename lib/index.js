/**
 * dsh-wechat-allsessions — standalone WeChat iLink bridge for all DSH sessions.
 * Requires no @xmanrui/dsh-im plugin. Uses DSH credentials + sessionController.
 */
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

import { createWeixinTransport, extractWeixinText, accountFromConfirmed, QR_BASE_URL, DEFAULT_API_BASE_URL } from './transport.js';
import { provisionAccount, readAccountRoster, removeSavedAccount } from './account.js';
import { normalizeSessionInventory } from './inventory.js';
import { loadRouteStore, parseRouteCommand, normalizeRoutes, isArchivedSession, WECHAT_HELP } from './router.js';
import { modelListText, resolveModelSelection } from './models.js';
import { buildBroadcastMessage, planDelivery } from './text.js';
import { createBroadcastEngine } from './events.js';
import { createTypingCoordinator } from './typing.js';import { createDesktopRestartDriver, restartTicketPath, readRestartTicket, writeRestartTicket, ticketActive, ticketReadyToNotify, RESTART_TTL_MS } from './restart.js';

let z;
try { z = (await import('@deepseek-ai/schemastery')).default; }
catch {
  const roots = [process.env.DSH_PROFILE_DIR, ...(process.env.USERPROFILE ? [join(process.env.USERPROFILE, '.dsh/profiles/desktop')] : []), join(homedir(), '.dsh/profiles/desktop')].filter(Boolean);
  let loaded = false;
  for (const root of roots) {
    const esm = join(root, 'node_modules/@deepseek-ai/schemastery/lib/index.mjs');
    if (!existsSync(esm)) continue;
    try { z = (await import(pathToFileURL(esm).href)).default; loaded = true; break; } catch { /* next */ }
  }
  if (!loaded) throw new Error('dsh-wechat-allsessions: schemastery is not resolvable');
}

export const name = 'dsh-wechat-allsessions';
export const version = '0.5.8';
export const inject = ['settings', 'webServer', 'sessions', 'sessionController', 'workspaceRegistry', 'credentials'];

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  broadcastAll: z.boolean().default(true).volatile(),
  typingIndicator: z.boolean().default(true).volatile(),
  progressUpdates: z.boolean().default(true).volatile(),
  defaultUserId: z.string().default('').volatile(),  activeBotId: z.string().default('').volatile(),
  maxChunkBytes: z.number().min(100).default(1500).volatile(),
  routeStorePath: z.string().default('').volatile(),
  accountConfigPath: z.string().default('').volatile(),
  statePath: z.string().default('').volatile(),
  includeSessionHint: z.boolean().default(true).volatile(),
  includeInternal: z.boolean().default(true).volatile(),
  includeSubagents: z.boolean().default(true).volatile(),
  format: z.union([z.const('plain'), z.const('markdown')]).default('plain').volatile(),
  sendLogLimit: z.number().min(1).default(20).volatile(),
});

export const DEFAULT_RULES = Object.freeze({
  enabled: true, broadcastAll: true, typingIndicator: true, progressUpdates: true,
  defaultUserId: '', activeBotId: '', maxChunkBytes: 1500,
  routeStorePath: '', accountConfigPath: '', statePath: '',
  includeSessionHint: true, includeInternal: true, includeSubagents: true,
  format: 'plain', sendLogLimit: 20,
});

export function unwrapVolatile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v]));
}

export function normalizeRules(input) {
  const raw = { ...DEFAULT_RULES, ...(input && typeof input === 'object' && !Array.isArray(input) ? input : {}) };
  const str = (v, max = 4096) => typeof v === 'string' ? v.trim().slice(0, max) : '';
  const int = (v, fallback, cap) => Number.isSafeInteger(v) && v >= 1 ? Math.min(v, cap) : fallback;
  return {
    enabled: raw.enabled === true,
    broadcastAll: raw.broadcastAll === true,
    typingIndicator: raw.typingIndicator !== false,
    progressUpdates: raw.progressUpdates !== false,
    defaultUserId: str(raw.defaultUserId, 256),    activeBotId: str(raw.activeBotId, 256),
    maxChunkBytes: int(raw.maxChunkBytes, 1500, 8000),
    routeStorePath: str(raw.routeStorePath),
    accountConfigPath: str(raw.accountConfigPath),
    statePath: str(raw.statePath),
    includeSessionHint: raw.includeSessionHint !== false,
    includeInternal: raw.includeInternal === true,
    includeSubagents: raw.includeSubagents === true,
    format: raw.format === 'markdown' ? 'markdown' : 'plain',
    sendLogLimit: int(raw.sendLogLimit, 20, 200),
  };
}

const json = (res, status, value) => {
  res.statusCode = status;
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
};
function readBody(req, maxBytes = 1_048_576) {
  return new Promise((ok, bad) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > maxBytes) { bad(new Error('request body too large')); req.destroy?.(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      // An empty body is legitimate here: requesting a QR code is a bodyless POST.
      if (text === '') { ok({}); return; }
      try { ok(JSON.parse(text)); } catch (e) { bad(e); }
    });
    req.on('error', bad);
  });
}
async function saveConfig(ctx, change) {
  const settings = ctx.get?.('settings');
  const rows = settings?.describe?.() ?? [];
  const row = rows.find(r => r.ns === name) ?? rows.find(r => String(r.ns).includes(name));
  if (!row) throw new Error('no configurable ' + name + ' entry');
  await settings.mutate(row.ns, Object.entries(change).map(([field, value]) => ({ op: 'set', path: [field], value })), undefined);
  return { ns: row.ns, fields: Object.keys(change) };
}

function homePaths(rules) {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return {
    accounts: rules.accountConfigPath || join(home, 'integrations', 'dsh-weixin', 'config.json'),
    state: rules.statePath || join(home, 'integrations', 'dsh-weixin', 'accounts'),
    routes: rules.routeStorePath || join(home, 'integrations', 'dsh-wechat-allsessions', 'sessions.json'),
  };
}

async function loadAccount(credentials, configPath, selectedBotId = '') {
  const raw = JSON.parse(await readFile(configPath, 'utf8'));
  const all = Array.isArray(raw?.accounts) ? raw.accounts : [];
  const account = selectedBotId ? all.find(x => x?.botId === selectedBotId) : all[0];
  if (!account?.tokenRef || !account?.botId) {
    throw new Error(selectedBotId ? 'selected WeChat account is not in the saved account list' : 'no reusable WeChat account');
  }
  const resolved = await credentials.resolve(account.tokenRef);
  const token = typeof resolved?.value === 'string' ? resolved.value.trim() : '';
  if (!token) throw new Error('WeChat token is empty for selected account');
  return {
    botId: account.botId,
    token,
    tokenRef: account.tokenRef,
    ownerUserId: typeof account.ownerUserId === 'string' ? account.ownerUserId.trim() : '',
    baseUrl: typeof account.baseUrl === 'string' ? account.baseUrl : DEFAULT_API_BASE_URL,
  };
}

async function readState(path) {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8'));
    return {
      getUpdatesBuf: typeof raw.getUpdatesBuf === 'string' ? raw.getUpdatesBuf : '',
      contextTokens: raw.contextTokens && typeof raw.contextTokens === 'object' ? raw.contextTokens : { users: {} },
      seenMessageIds: Array.isArray(raw.seenMessageIds) ? raw.seenMessageIds : [],
      lastContextToken: typeof raw.lastContextToken === 'string' ? raw.lastContextToken : '',
      users: raw.users && typeof raw.users === 'object' ? raw.users : {},
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return { getUpdatesBuf: '', contextTokens: { users: {} }, seenMessageIds: [], lastContextToken: '', users: {} };
  }
}
async function writeState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  const { rename } = await import('node:fs/promises');
  await rename(tmp, path);
}

function describeSession(session) {
  const header = session?.header ?? {};
  const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events;
  let title = typeof session?.title === 'string' ? session.title
    : typeof header.title === 'string' ? header.title : '';
  if (Array.isArray(events)) for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session/title' && typeof events[i].data?.title === 'string') { title = events[i].data.title; break; }
  }
  const archived = isArchivedSession(session) ? true
    : session?.archived === false || header.archived === false ? false : undefined;
  return { cwd: typeof header.cwd === 'string' ? header.cwd : '', title,
    // Parentage alone is not a subagent: ordinary forks also have a parent.
    isSubagent: header.origin === 'subagent', archived };
}

function sessionRecord(session, event) {
  const sessionId = session?.id ?? session?.sessionId ?? session?.session_id;
  const meta = describeSession(session);
  if (event?.type === 'session/archive' || event?.type === 'session/archived') meta.archived = true;
  if (event?.type === 'session/unarchive' || event?.type === 'session/unarchived') meta.archived = false;
  if (event?.type === 'session/title' && typeof event.data?.title === 'string') meta.title = event.data.title;
  return { sessionId, ...meta };
}

function readPersistedConfig(ctx) {
  try {
    const rows = ctx.get?.('settings')?.describe?.();
    if (!Array.isArray(rows)) return {};
    const id = ctx.fiber?.entry?.options?.id;
    const row = rows.find(r => r.ns === id) ?? rows.find(r => String(r.ns).includes(name));
    return unwrapVolatile(row?.value);
  } catch { return {}; }
}

export function apply(ctx, config = {}, internals = {}) {
  const initialDirect = unwrapVolatile(ctx.fiber?.entry?.options?.config);
  let rules = normalizeRules({ ...unwrapVolatile(config), ...readPersistedConfig(ctx), ...initialDirect });
  let sendLog = [];
  let routes = null;
  let routeLoading = null;
  let account = null;
  let bridgeState = null;
  let legacyContextTokens = Object.create(null);
  let statePath = '';
  let polling = false;  let pollHealthy = false;
  let stopped = false;
  let abort = new AbortController();
  let pollTask = null;
  let inventoryTimer = null;
  let pollRecoveryTimer = null;
  let pendingBroadcasts = [];
  let flushTask = null;
  const staleContextUsers = new Set();
  let rateLimitedUntil = 0;
  let rateLimitTimer = null;
  let rateLimitAttempts = 0;
  const eventHealth = { seen: 0, turnStarts: 0, turnEnds: 0, lastEventAt: null,
    lastTurnEndAt: null, lastFinalApiAcceptedAt: null, lastBroadcastAttemptAt: null,
    lastPollOkAt: null, lastPollErrorAt: null, lastPollErrorCode: null };
  const typingHealth = { lastOkAt: null, lastErrorAt: null, lastErrorCode: null };
  let discoveredSessions = []; // Host directory, never the bound route store.
  let inventoryStatus = { available: false, supported: false, complete: false, source: 'not-queried', rawCount: 0, reportedTotal: null };
  const desktopRestart = internals.desktopRestart ?? createDesktopRestartDriver();
  let restartMonitorTimer = null;
  let restartNotificationBusy = false;
  let restartQueued = false;

  const logger = internals.logger ?? ctx.logger;
  const log = (level, text) => { try { logger?.[level]?.(text); } catch { /* optional */ } };
  const transport = internals.transport ?? createWeixinTransport({ fetchImpl: internals.fetchImpl, baseUrl: internals.baseUrl ?? DEFAULT_API_BASE_URL });
  const controller = internals.sessionController ?? ctx.get?.('sessionController');
  const workspaceRegistry = internals.workspaceRegistry ?? ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry;
  const credentials = internals.credentials ?? ctx.get?.('credentials');

  async function ensureRoutes() {
    if (routes) return routes;
    if (!routeLoading) {
      routeLoading = loadRouteStore(homePaths(rules).routes).then(store => { routes = store; return store; })
        .catch(error => { routeLoading = null; throw error; });
    }
    return routeLoading;
  }

  function archivedIds() {
    const ids = workspaceRegistry?.archivedSessionIds;
    return Array.isArray(ids) ? new Set(ids.map(String)) : null;
  }
  function directoryRecord(summary, archiveSet) {
    const item = sessionRecord(summary);
    const projections = summary?.projections?.values ?? {};
    const sessionId = item.sessionId;
    return {
      ...item,
      title: typeof projections.title === 'string' && projections.title.trim()
        ? projections.title.trim() : item.title,
      cwd: typeof projections.workingDirectory === 'string'
        ? projections.workingDirectory : (summary?.cwd ?? item.cwd),
      // Host `origin` is authoritative. A normal fork may carry parentSessionId,
      // so parentage by itself must NOT hide an ordinary user conversation.
      isSubagent: summary?.origin === 'subagent' || item.isSubagent,
      blank: summary?.blank === true,
      archived: archiveSet && typeof sessionId === 'string'
        ? (archiveSet.has(String(sessionId)) || item.archived === true) : item.archived,
    };
  }
  function visibleUserSessions() {
    // Match the DSH Workspace browser's default visibility: ordinary Sessions
    // only; exclude archived, subagent child sessions and blank placeholders.
    // Never infer that a Session is unarchived when the Host archive registry
    // is unavailable. Hidden records remain untouched in DSH persistence.
    if (!inventoryStatus.available || !inventoryStatus.complete || !inventoryStatus.archiveVerified)
      return null;
    return discoveredSessions.filter(row => row.archived === false
      && row.isSubagent !== true && row.blank !== true);
  }

  async function syncSessionInventory() {
    const store = await ensureRoutes();
    if (typeof controller?.list !== 'function') {
      inventoryStatus = { available: false, supported: false, complete: false, source: 'persistent-directory-unavailable', rawCount: 0, reportedTotal: null };
      return store.listSessions();
    }
    let result;
    try { result = await controller.list({}, abort.signal); }
    catch {
      inventoryStatus = { ...inventoryStatus, available: false, complete: false, source: 'persistent-directory-error' };
      throw new Error('DSH persistent Session directory unavailable');
    }
    const normalized = normalizeSessionInventory(result);
    if (!normalized.supported || !Array.isArray(result?.items)) {
      inventoryStatus = { available: false, supported: false, complete: false, source: 'unsupported-persistent-directory', rawCount: 0, reportedTotal: null };
      throw new Error('Unsupported DSH persistent Session directory');
    }
    const archiveSet = archivedIds();
    const records = normalized.records.map(item => directoryRecord(item, archiveSet));
    // Refuse to claim a future paginated Host result is the full directory.
    const complete = !Boolean(result?.hasMore || result?.hasNextPage || result?.nextCursor || result?.nextPageToken
      || result?.pageInfo?.hasNextPage)
      && (normalized.reportedTotal === null || normalized.reportedTotal <= normalized.rawCount);
    if (complete) discoveredSessions = records;
    inventoryStatus = {
      available: true, supported: true, complete, source: 'sessionController.list',
      rawCount: normalized.rawCount, reportedTotal: records.length,
      matched: records.length, archiveVerified: archiveSet !== null,
      visibleCount: archiveSet === null ? null
        : records.filter(r => r.archived === false && !r.isSubagent && !r.blank).length,
    };
    await store.syncSessions(records, { autoBind: complete });
    return store.listSessions();
  }

  function beginInventoryWatch() {
    if (inventoryTimer) return;
    // Reconcile idle/new conversations even if DSH does not emit a session/event.
    inventoryTimer = setInterval(() => {
      void syncSessionInventory().catch(error => log('warn', 'wechat-assistant: inventory sync failed: ' + (error?.message ?? error)));
    }, Math.max(25, internals.inventoryPollMs ?? 15_000));
    inventoryTimer.unref?.();
  }


  const currentRules = () => ({ ...rules, buildMessage: (context, text) => buildBroadcastMessage({
    title: context.title, cwd: context.cwd, sessionId: context.sessionId, text,
    maxChars: 4000, includeHint: rules.includeSessionHint,
  }) });

  const typing = createTypingCoordinator({
    transport,
    credentialsFor: (userId) => account && rules.typingIndicator && rules.enabled && !stopped
      ? { token: account.token, baseUrl: account.baseUrl,
        contextToken: contextTokenFor(userId), signal: abort.signal }
      : null,
    onError: (code) => {
      typingHealth.lastErrorAt = Date.now();
      typingHealth.lastErrorCode = code;
      log('warn', 'wechat-assistant: native typing [' + code + ']');
    },
    onStatus: (name) => {
      if (name === 'started' || name === 'refresh-ok') typingHealth.lastOkAt = Date.now();
    },
  });
  function progressText(context, update) {
    if (update?.stage !== 'started') return null;
    const message = typeof update?.message === 'string' ? update.message.trim() : '';
    if (!message) return '已开始思考。';
    const prefix = '已开始思考：\n';
    const ellipsis = '…';
    const limit = Math.max(100, Number(rules.maxChunkBytes) || 1500);
    const budget = limit - Buffer.byteLength(prefix + ellipsis, 'utf8');
    if (budget <= 0) return '已开始思考。';
    let clipped = '';
    let used = 0;
    for (const ch of message) {
      const size = Buffer.byteLength(ch, 'utf8');
      if (used + size > budget) { clipped += ellipsis; break; }
      clipped += ch;
      used += size;
    }
    return prefix + clipped;
  }
  const engine = createBroadcastEngine({
    rules: currentRules(),
    describeSession: async (session) => describeSession(session),
    isImOwned: internals.isImOwned ?? ((rpcId) => typeof rpcId === 'string' && rpcId.startsWith('wechat-allsessions-')),
    send: async (context, text) => {
      if (!account) return { sent: false, reason: 'no-account' };
      const userId = rules.defaultUserId || account.ownerUserId || context.userId || context.senderId;
      if (!userId) return { sent: false, reason: 'no-user-id' };
      const contextToken = contextTokenFor(userId);
      if (!contextToken) return { sent: false, reason: 'no-context-token: send /help to the bot once' };
      const plan = planDelivery(text, { maxBytes: rules.maxChunkBytes, maxChunks: 20 });      if (plan.items.length === 0) return { sent: false, reason: 'no-complete-sentence-within-limit' };
      if (Date.now() < rateLimitedUntil) {
        queuePendingBroadcast(userId, plan.items.join(''), context.sessionId);
        scheduleRateLimitRetry(rateLimitedUntil - Date.now());
        throw Object.assign(new Error('WeChat rate limit cooldown'), { code: 'rate-limited', status: '-2' });
      }
      for (let index = 0; index < plan.items.length; index++) {
        const part = plan.items[index];
        try {
          const result = await transport.sendText({
            token: account.token, baseUrl: account.baseUrl, toUserId: userId,
            text: part, contextToken, signal: abort.signal,
          });
          if (result?.sent === false) return result;
        } catch (error) {
         if (error?.code === 'stale-token') {
           staleContextUsers.add(userId);
           queuePendingBroadcast(userId, plan.items.slice(index).join(''), context.sessionId);
         } else if (error?.code === 'rate-limited') {
           queuePendingBroadcast(userId, plan.items.slice(index).join(''), context.sessionId);
           noteRateLimited();
         }
         throw error;
       }
     }
     rateLimitedUntil = 0;
     rateLimitAttempts = 0;
      // Follow the result: the session that just broadcast becomes the reply target.
      await switchReplyRoute(userId, context.sessionId, { title: context.title, cwd: context.cwd });
      return { sent: true, chunks: plan.items.length, truncated: plan.truncated };
    },
    onLog: (entry) => {
      try {
        eventHealth.lastBroadcastAttemptAt = entry.at;
        if (entry.ok) eventHealth.lastFinalApiAcceptedAt = entry.at;
        sendLog = [...sendLog, entry].slice(-Math.max(1, rules.sendLogLimit));
      } catch { /* best effort */ }
    },
    onTurnEnd: (sessionId) => { void typing.stop(sessionId); },
    onProgress: async (context, update) => {
      if (!rules.enabled || stopped || !account) return;
      const userId = rules.defaultUserId || account.ownerUserId;
      if (update.stage === 'started' && userId) void typing.start(context.sessionId, userId);
      if (!rules.progressUpdates) return;
      const token = userId ? contextTokenFor(userId) : null;
      const text = progressText(context, update);
      if (!token || !text) return;
      try {
        await transport.sendText({
          token: account.token, baseUrl: account.baseUrl, toUserId: userId,
          text, contextToken: token, signal: abort.signal,
        });
     } catch (error) {
       if (error?.code === 'stale-token') {
         staleContextUsers.add(userId);
         queuePendingBroadcast(userId, text, context.sessionId);
       } else if (error?.code === 'rate-limited') {
         queuePendingBroadcast(userId, text, context.sessionId);
         noteRateLimited();
       }
       log('warn', 'wechat-assistant: safe progress delivery failed');
     }
    },
    logger,
    shouldSkip: async (context) => {
      if (stopped || !rules.broadcastAll || context.archived) return true;
      const store = await ensureRoutes();
      await store.syncSessions([{ ...context, sessionId: context.sessionId }], { trusted: true });
      const entry = store.getSession(context.sessionId);
      if (!context.title && entry?.title) context.title = entry.title;
      return !entry || entry.archived || entry.broadcastEnabled === false;
    },
  });

  async function submitPrompt(sessionId, text, idempotencyKey) {
    if (!controller || typeof controller.prompt !== 'function') throw new Error('sessionController.prompt unavailable');
    const rpcId = 'wechat-allsessions-' + (idempotencyKey
      ? createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32) : randomUUID());
    const currentRecipient = rules.defaultUserId || account?.ownerUserId;
    if (currentRecipient) void typing.start(sessionId, currentRecipient);
    try {
      const result = await controller.prompt({ requestId: rpcId, sessionId, mode: 'queue',
        content: [{ type: 'text', text }] }, abort.signal);
      if (result?.accepted === false || result?.ok === false)
        throw new Error('DSH session controller rejected the prompt');
      return result;
    } catch (error) {
      void typing.stop(sessionId);
      throw error;
    }
  }

  async function createSessionForUser(userId) {
    if (!controller || typeof controller.create !== 'function')
      throw new Error('sessionController.create unavailable');
    const store = await ensureRoutes();
    const previousRoute = store.get(userId);
    const previousSession = previousRoute ? store.getSession(previousRoute.sessionId) : null;
    let created;
    try {
      created = await controller.create({});
    } catch (error) {
      if (!previousSession?.cwd) throw error;
      created = await controller.create({ cwd: previousSession.cwd });
    }
    const sessionId = typeof created === 'string' ? created
      : typeof created?.sessionId === 'string' ? created.sessionId
        : typeof created?.id === 'string' ? created.id : '';
    if (!sessionId) throw new Error('sessionController.create returned no sessionId');
    const entry = await store.bind(sessionId, {
      title: '', cwd: typeof created?.cwd === 'string' ? created.cwd : (previousSession?.cwd ?? ''), archived: false,
    });
    await store.set(userId, sessionId, { title: entry.title, cwd: entry.cwd });
    return entry;
  }

  function contextTokenFor(userId) {
    const nested = bridgeState?.contextTokens?.users?.[userId]?.token;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
    const flat = bridgeState?.contextTokens?.[userId]?.token ?? bridgeState?.contextTokens?.[userId]?.contextToken;
    if (typeof flat === 'string' && flat.trim()) return flat.trim();
    return legacyContextTokens[userId];
  }

  // The most recently broadcast result becomes WeChat's reply target so a
  // follow-up text continues the session the user just heard from.
  async function switchReplyRoute(userId, sessionId, meta = {}) {
    try {
      const store = await ensureRoutes();
      const target = store.getSession(sessionId);
      if (!target || target.archived) return;
      await store.set(userId, sessionId, {
        title: meta.title || target.title || '',
        cwd: meta.cwd || target.cwd || '',
      });
    } catch { /* route switching is best-effort after delivery */ }
  }

  function queuePendingBroadcast(userId, text, sessionId) {
    if (!text) return;
    if (pendingBroadcasts.some(entry => entry.userId === userId && entry.sessionId === sessionId && entry.text === text)) return;
    pendingBroadcasts.push({ userId, sessionId, text, at: Date.now() });
    if (pendingBroadcasts.length > 20) pendingBroadcasts = pendingBroadcasts.slice(-20);
  }

  function scheduleRateLimitRetry(delayMs) {
    if (rateLimitTimer) return;
    const wait = Math.max(1_000, delayMs);
    rateLimitTimer = setTimeout(() => {
      rateLimitTimer = null;
      void flushPendingBroadcasts().catch(() => {});
    }, wait);
    rateLimitTimer.unref?.();
  }

  function noteRateLimited() {
    rateLimitAttempts = Math.min(rateLimitAttempts + 1, 5);
    const base = Math.max(10, Number(internals.rateLimitBaseMs) || 30_000);
    const cap = Math.max(base, Number(internals.rateLimitMaxMs) || 300_000);
    const delay = Math.min(cap, base * (2 ** (rateLimitAttempts - 1)));
    rateLimitedUntil = Date.now() + delay;
    scheduleRateLimitRetry(delay);
    return delay;
  }

  async function flushPendingBroadcasts(userId = null) {
    if (flushTask) return flushTask;
    flushTask = (async () => {
      if (!account || !bridgeState || !pendingBroadcasts.length) return;
      let index = 0;
      while (index < pendingBroadcasts.length) {
        if (Date.now() < rateLimitedUntil) {
          scheduleRateLimitRetry(rateLimitedUntil - Date.now());
          break;
        }
        const entry = pendingBroadcasts[index];
        const targetUser = entry.userId || rules.defaultUserId || account.ownerUserId;
        if (!targetUser || (userId && targetUser !== userId) || staleContextUsers.has(targetUser)) { index += 1; continue; }
        const contextToken = contextTokenFor(targetUser);
        if (!contextToken) { index += 1; continue; }
        const plan = planDelivery(entry.text, { maxBytes: rules.maxChunkBytes, maxChunks: 20 });
        let delivered = true;
        for (const part of plan.items) {
          try {
            const result = await transport.sendText({
              token: account.token, baseUrl: account.baseUrl, toUserId: targetUser,
              text: part, contextToken, signal: abort.signal,
            });
            if (result?.sent === false) { delivered = false; break; }
         } catch (error) {
           delivered = false;
           if (error?.code === 'stale-token') staleContextUsers.add(targetUser);
           else if (error?.code === 'rate-limited') noteRateLimited();
           break;
         }
        }
        if (!delivered) break;
        rateLimitedUntil = 0;
        rateLimitAttempts = 0;
        pendingBroadcasts.splice(index, 1);
        await switchReplyRoute(targetUser, entry.sessionId);
        const at = Date.now();
        eventHealth.lastFinalApiAcceptedAt = at;
        sendLog = [...sendLog, { at, kind: 'wechat-retry', ok: true, sessionId: entry.sessionId, chunks: plan.items.length }]
          .slice(-Math.max(1, rules.sendLogLimit));
      }
    })().finally(() => { flushTask = null; });
    return flushTask;
  }

  async function loadLegacyContextTokens(paths) {
    legacyContextTokens = Object.create(null);
    // Read-only migration: never reset or alter the preexisting dsh-im state.
    try {
      const legacy = JSON.parse(await readFile(join(paths.state, account.botId, 'state.json'), 'utf8'));
      for (const userId of [account.ownerUserId, rules.defaultUserId].filter(Boolean)) {
        const token = legacy?.contextTokens?.users?.[userId]?.token
          ?? legacy?.contextTokens?.[userId]?.token
          ?? legacy?.contextTokens?.[userId]?.contextToken;
        if (typeof token === 'string' && token.trim()) legacyContextTokens[userId] = token.trim();
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') log('warn', 'wechat-assistant: could not reuse legacy context state');
    }
  }

  async function reply(userId, text) {
    const at = Date.now();
    try {
      if (!account) throw new Error('no-account');
      const plan = planDelivery(text, { maxBytes: rules.maxChunkBytes, maxChunks: 20 });
      for (const part of plan.items) {
        const result = await transport.sendText({
          token: account.token, baseUrl: account.baseUrl, toUserId: userId,
          text: part, contextToken: contextTokenFor(userId), signal: abort.signal,
        });
        if (result?.sent === false) throw new Error(result?.reason || 'send-refused');
      }
      sendLog = [...sendLog, { at, kind: 'wechat-command', ok: true, chunks: plan.items.length }].slice(-Math.max(1, rules.sendLogLimit));
    } catch (error) {
      if (error?.code === 'rate-limited') noteRateLimited();
      // Never write WeChat IDs, tokens or command payloads to logs.
      const reason = error?.code ?? (error?.message === 'no-account' ? 'no-account' : 'reply-failed');
      sendLog = [...sendLog, { at, kind: 'wechat-command', ok: false, reason }].slice(-Math.max(1, rules.sendLogLimit));
      throw error;
    }
  }


  function clearRestartMonitor() {
    if (restartMonitorTimer) { clearInterval(restartMonitorTimer); restartMonitorTimer = null; }
  }

  async function attemptRestartNotification() {
    if (restartNotificationBusy || !account || stopped || !rules.enabled) return;
    restartNotificationBusy = true;
    try {
      const file = restartTicketPath(homePaths(rules).state, account.botId);
      let ticket = await readRestartTicket(file);
      if (!ticket || ['notified', 'cancelled', 'timed-out', 'failed-notified'].includes(ticket.phase)) {
        clearRestartMonitor();
        return;
      }
      if (ticket.botId !== account.botId || (ticket.userId !== account.ownerUserId
        && (!rules.defaultUserId || ticket.userId !== rules.defaultUserId))) {
        clearRestartMonitor();
        return;
      }
      if (ticket.phase === 'failed') {
        if (!contextTokenFor(ticket.userId)) return;
        await reply(ticket.userId, 'DSH Desktop 重启未成功。请检查应用运行状态，未发送“重启完成”的确认。');
        await writeRestartTicket(file, { ...ticket, phase: 'failed-notified', notifiedAt: Date.now() });
        clearRestartMonitor();
        return;
      }
      if (!ticketActive(ticket)) {
        if (Date.now() >= Number(ticket.expiresAt)) {
          await writeRestartTicket(file, { ...ticket, phase: 'timed-out' });
          clearRestartMonitor();
        }
        return;
      }
      if (['armed', 'executing'].includes(ticket.phase) && contextTokenFor(ticket.userId)) {
        if (internals.autoStart !== false && !pollHealthy) return;
        // The worker may exit after Desktop relaunched but before recording
        // success. Reconcile only if the OLD PID is gone and the NEW root
        // matches the same verified Desktop executable.
        const current = await desktopRestart.inspect();
        if (current.pid !== ticket.oldMainPid && current.exePath === ticket.exePath) {
          let oldExited = false;
          try { process.kill(ticket.oldMainPid, 0); }
          catch (error) { if (error?.code === 'ESRCH') oldExited = true; }
          if (oldExited) {
            const latest = await readRestartTicket(file);
            if (latest?.requestId === ticket.requestId && ['armed', 'executing'].includes(latest.phase)) {
              ticket = { ...latest, phase: 'restarted', newMainPid: current.pid, finishedAt: Date.now() };
              await writeRestartTicket(file, ticket);
            }
          }
        }
      }
      if (ticket.phase !== 'restarted' || !contextTokenFor(ticket.userId)) return;
      if (internals.autoStart !== false && !pollHealthy) return;
      // The Desktop main PID must have changed, and the current Host must
      // have fully initialized its WeChat account before acknowledging success.
      const currentMain = await desktopRestart.inspect();
      if (!ticketReadyToNotify(ticket, {
        botId: account.botId, userId: ticket.userId, mainPid: currentMain.pid,
      })) return;
      // Never claim completion while the one-shot scheduled task, its worker,
      // or any old Desktop executable instance is still present.
      if (typeof desktopRestart.verifyClean === 'function') {
        await desktopRestart.verifyClean(file);
      }
      await reply(ticket.userId, '✅ DSH Desktop 已完成重启，微信助手已恢复连接。');
      await writeRestartTicket(file, { ...ticket, phase: 'notified', notifiedAt: Date.now() });
      clearRestartMonitor();
    } catch {
      // Keep the ticket for a bounded retry; never expose its private user ID.
      log('warn', 'wechat-assistant: desktop restart confirmation pending retry');
    } finally {
      restartNotificationBusy = false;
    }
  }

  async function beginRestartMonitor() {
    if (restartMonitorTimer || !account || stopped) return;
    const ticket = await readRestartTicket(restartTicketPath(homePaths(rules).state, account.botId));
    if (!ticket || !['armed', 'executing', 'restarted', 'failed'].includes(ticket.phase)) return;
    restartMonitorTimer = setInterval(() => { void attemptRestartNotification(); },
      Math.max(200, internals.restartMonitorMs ?? 3_000));
    restartMonitorTimer.unref?.();
    void attemptRestartNotification();
  }

  async function armDesktopRestart(userId) {
    if (!account) throw new Error('no-bound-wechat-account');
    const file = restartTicketPath(homePaths(rules).state, account.botId);
    let prior;
    try { prior = await readRestartTicket(file); }
    catch { throw Object.assign(new Error('restart-state-read-failed'), { code: 'restart-state-read-failed' }); }
    if (ticketActive(prior)) {
      await reply(userId, 'DSH Desktop 已有重启请求正在执行，不会重复重启。完成后会通过微信通知。');
      return null;
    }
    const main = await desktopRestart.inspect();
    const requestedAt = Date.now();
    const ticket = {
      version: 1, requestId: randomUUID(), phase: 'armed',
      botId: account.botId, userId, requestedAt,
      expiresAt: requestedAt + RESTART_TTL_MS,
      oldMainPid: main.pid, newMainPid: null, exePath: main.exePath,
    };
    try { await writeRestartTicket(file, ticket); }
    catch { throw Object.assign(new Error('restart-state-write-failed'), { code: 'restart-state-write-failed' }); }
    try {
      await reply(userId, '已收到 /restart，正在启动一次性重启任务。确认启动后会重启 DSH Desktop（当前任务可能中断）；完成并恢复微信连接后自动通知。');
    } catch (error) {
      await writeRestartTicket(file, { ...ticket, phase: 'cancelled' }).catch(() => {});
      throw Object.assign(new Error('restart-ack-failed'), { code: 'restart-ack-failed' });
    }
    return { file, ticket };
  }

  async function handleInbound(message) {
    const userId = typeof message?.from_user_id === 'string' ? message.from_user_id.trim() : '';
    const text = extractWeixinText(message);
    if (!userId || !text || message?.message_type === 2 || !rules.enabled) return;
    // Local DSH sessions are private. A random WeChat sender cannot bind or
    // enumerate sessions just because they know the bot's contact address.
    const owner = Boolean(account?.ownerUserId) && userId === account.ownerUserId;
    const explicitlyTrusted = Boolean(rules.defaultUserId) && userId === rules.defaultUserId;
    if (!owner && !explicitlyTrusted) {
      log('warn', 'wechat-allsessions: rejected untrusted sender');
      return;
    }
    const messageId = typeof message.message_id === 'string' ? message.message_id : String(message.message_id ?? '');
    if (messageId && bridgeState.seenMessageIds.includes(messageId)) return;
    if (typeof message.context_token === 'string' && message.context_token.trim()) {
      const nested = bridgeState.contextTokens?.users && typeof bridgeState.contextTokens.users === 'object'
        ? bridgeState.contextTokens.users : {};
      bridgeState.contextTokens = {
        ...(bridgeState.contextTokens ?? {}),
        users: { ...nested, [userId]: { token: message.context_token.trim() } },
      };
      staleContextUsers.delete(userId);
      // This state may be saved independently; it does not acknowledge the message.
      await writeState(statePath, bridgeState);
      // A fresh inbound message renews WeChat's reply window: retry any
      // final replies that could not be delivered while it was expired.
      await flushPendingBroadcasts(userId).catch(error =>
        log('warn', 'wechat-assistant: pending broadcast flush failed: ' + (error?.message ?? error)));
    }
    const store = await ensureRoutes();
    // A fresh inbound message also renews WeChat's typing session: retry
    // "typing" for any turn that is still running.
    for (const sessionId of engine.activeSessionIds ?? []) {
      const entry = store.getSession(sessionId);
      if (entry && !entry.archived && entry.broadcastEnabled !== false) void typing.start(sessionId, userId);
    }
    const command = parseRouteCommand(text);
    if (command && !['restart', 'status', 'models-list', 'models-usage'].includes(command.kind)) {
      try { await syncSessionInventory(); }
      catch { log('warn', 'wechat-assistant: persistent Session directory refresh failed'); }
    }
    let restartAction = null;
    if (command?.kind === 'help') {
      await reply(userId, WECHAT_HELP);
    } else if (command?.kind === 'status') {
      const bound = store.listSessions(true);
      const route = store.get(userId);
      const ready = Boolean(contextTokenFor(userId));
      const recent = sendLog.filter(row => row.kind !== 'wechat-command').at(-1);
      const when = at => at ? new Date(at).toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai', hour12: false,
      }) : '暂无记录';
      const safeReason = /^[a-z0-9-]{1,60}$/iu.test(String(recent?.reason ?? ''))
        ? recent.reason : '未知';
      await reply(userId, [
        '微信助手 v' + version + '｜运行状态',
        '账号：' + (account ? '已加载' : '未连接') + '；接收轮询：' + (polling ? '正常运行' : '未运行'),
        '微信上下文：' + (staleContextUsers.has(userId)
          ? '已过期（给机器人发任意消息即可恢复并补发）'
          : ready ? '已保存' : '缺失（需要微信发来新消息）'),
        '待补发广播：' + pendingBroadcasts.length,
        '广播：' + (rules.broadcastAll ? '开启' : '关闭') + '；已绑定：'
          + bound.length + '；允许广播：' + bound.filter(x => !x.archived && x.broadcastEnabled).length,
        '当前回复目标：' + (route?.title || route?.sessionId || '尚未选择'),
        '原生正在输入：' + (rules.typingIndicator ? '开启' : '关闭')
          + '；正在输入会话：' + typing.activeCount,
        '开始思考通知：' + (rules.progressUpdates ? '开启' : '关闭')
          + '；DSH 活动回合：' + engine.activeTurns,
        '最近 DSH 事件：' + when(eventHealth.lastEventAt),
        '最近回合结束：' + when(eventHealth.lastTurnEndAt),
        '最近最终回复 API 受理：' + when(eventHealth.lastFinalApiAcceptedAt),
        '最近广播记录：' + (recent ? recent.ok ? 'API 已受理（不代表客户端已展示）'
          : '未发出或被跳过（' + safeReason + '）' : '暂无'),
        '最近微信轮询成功：' + when(eventHealth.lastPollOkAt),
      ].join('\n'));
    } else if (command?.kind === 'restart') {
      if (restartQueued) {
        await reply(userId, 'DSH Desktop 重启已经开始，请勿重复发送 /restart。');
      } else {
        restartQueued = true;
        try {
          restartAction = await armDesktopRestart(userId);
        } catch (error) {
          restartQueued = false;
          // Avoid masking storage/transport failures as a process-detection error.
          const code = typeof error?.code === 'string' ? error.code : '';
          const reason = code === 'desktop-not-running' ? 'DSH Desktop 当前未运行'
            : code === 'desktop-root-ambiguous' ? '存在多个无法区分的 Desktop 根进程'
              : code === 'desktop-bundle-missing' ? '主程序安装包校验不通过'
                : code === 'restart-state-read-failed' ? '重启状态文件读取失败'
                  : code === 'restart-state-write-failed' ? '重启状态文件写入失败'
                    : code === 'restart-ack-failed' ? '微信重启受理回执未发送成功'
                      : 'Desktop 主进程检查未通过';
          const safeCode = /^[a-z][a-z0-9-]{0,48}$/.test(code) ? code : 'unknown';
          log('warn', 'wechat-assistant: desktop restart rejected; code=' + safeCode);
          await reply(userId, 'DSH Desktop 未执行重启：' + reason + '（' + safeCode + '）。');
        }
      }
    } else if (command?.kind === 'models-usage') {
      await reply(userId, '模型命令：\n/models list\n/models list -c\n/models list <渠道ID>\n/models <渠道ID> <模型ID>\n翻页：/models list -p 2\n列表中每个模型下面都有可直接复制的完整切换命令。');
    } else if (command?.kind === 'models-list' || command?.kind === 'models-select') {
      if (typeof controller?.modelCatalog !== 'function') {
        await reply(userId, '当前 DSH Host 未提供模型目录接口，无法列出或选择真实模型。');
      } else {
        let catalog;
        try { catalog = await controller.modelCatalog(); }
        catch {
          // Never echo provider exceptions: some upstream errors contain URLs or tokens.
          log('warn', 'wechat-assistant: Host model catalog unavailable');
          await reply(userId, 'DSH 模型目录暂时不可用，请稍后重试。');
        }
        if (catalog && command.kind === 'models-list') {
          try {
            const result = modelListText(catalog, command);
            await reply(userId, result.error ?? result.text);
          } catch {
            await reply(userId, 'DSH 返回了无法解析的模型目录，未列出任何未经确认的模型。');
          }
        } else if (catalog && command.kind === 'models-select') {
          const route = store.get(userId);
          const target = route ? store.getSession(route.sessionId) : null;
          if (!route || !target || target.archived) {
            await reply(userId, '请先使用 /list 和 /session <会话ID> 选择未归档的 DSH 会话，再切换模型。');
          } else if (!resolveModelSelection(catalog, command.channel, command.model)) {
            await reply(userId, '指定的渠道或模型不在当前 DSH 可用目录中。请使用 /models list -c 和 /models list <渠道ID> 检查精确模型 ID。');
          } else if (typeof controller.selectModel !== 'function') {
            await reply(userId, '当前 DSH Host 不支持会话模型切换接口，未修改原会话。');
          } else {
            try {
              const selected = resolveModelSelection(catalog, command.channel, command.model);
              const result = await controller.selectModel({ sessionId: route.sessionId, ...selected });
              if (result?.selected?.provider !== selected.provider
                  || result.selected.model !== selected.model)
                throw new Error('model-selection-not-confirmed');
              await reply(userId, '已为当前 DSH 会话选择模型：\n渠道：' + selected.provider
                + '\n模型：' + selected.model
                + '\n会话：' + (target.title || route.sessionId)
                + '\n从下一次模型请求生效。其他已存在会话不会直接切换；DSH 也可能将本次选择设为新会话默认模型。');
            } catch {
              // Host rejects unavailable or busy Sessions; never claim success.
              log('warn', 'wechat-assistant: Host rejected session-local model selection');
              await reply(userId, 'DSH 未确认本次模型切换，当前会话设置保持原样。请确认该渠道模型可用后重试。');
            }
          }
        }
      }
    } else if (command?.kind === 'list-usage' || command?.kind === 'session-usage') {
      await reply(userId, command.kind === 'list-usage'
        ? '全部会话：/list 或 /list -p 2。'
        : '已绑定列表：/session；绑定：/session add <会话ID>；解绑：/session remove <会话ID>；清空：/session clear；选择：/session <会话ID>。');
    } else if (command?.kind === 'list') {
      const visible = visibleUserSessions();
      if (!visible) {
        await reply(userId, '无法确认 DSH 完整会话目录或归档状态，请稍后重试；不会列出未经核实的历史会话。');
      } else {
        const all = visible;
        const pages = Math.max(1, Math.ceil(all.length / 20));
        if (command.page > pages) {
          await reply(userId, '全部会话仅有 ' + pages + ' 页。');
        } else {
          const page = all.slice((command.page - 1) * 20, command.page * 20);
          const lines = page.flatMap((entry, i) => {
            const bound = store.getSession(entry.sessionId);
            const status = bound ? '🔗 已绑定' : '◯ 未绑定';
            const label = ((command.page - 1) * 20 + i + 1) + '. ' + status + ' '
              + (entry.title || '未命名会话') + '\nID: ' + entry.sessionId;
            return [label, ...(!bound ? ['/session add ' + entry.sessionId] : [])];
          });
          await reply(userId, 'DSH 未归档普通会话（' + all.length + ' 个，第 ' + command.page + '/' + pages + ' 页）：\n'
            + (lines.join('\n') || '当前没有会话。')
            + (command.page < pages ? '\n下一页：/list -p ' + (command.page + 1) : ''));
        }
      }
    } else if (command?.kind === 'session-list' || command?.kind === 'broadcast-list') {
      const entries = store.listSessions(true);
      const pageNumber = command.page ?? 1;
      const pages = Math.max(1, Math.ceil(entries.length / 20));
      if (pageNumber > pages) {
        await reply(userId, '已绑定会话仅有 ' + pages + ' 页。');
      } else {
        const page = entries.slice((pageNumber - 1) * 20, pageNumber * 20);
        const lines = page.map(r => (r.archived ? '📦 已归档' : r.broadcastEnabled ? '🟢 广播开' : '🔕 广播关')
          + ' ' + (r.title || '未命名会话') + '\nID: ' + r.sessionId);
        await reply(userId, lines.length
          ? '微信助手已绑定会话（' + entries.length + ' 个，第 ' + pageNumber + '/' + pages + ' 页）：\n'
            + lines.join('\n') + (pageNumber < pages ? '\n下一页：/session -p ' + (pageNumber + 1) : '')
          : '尚未绑定会话。发送 /list 查看全部会话；未归档的新会话会自动绑定。');
      }
    } else if (command?.kind === 'session-add') {
      const visible = visibleUserSessions();
      if (!visible) {
        await reply(userId, '无法核实完整会话目录或归档状态，未执行绑定。请稍后重试 /list。');
      } else {
        const entry = visible.find(r => r.sessionId === command.sessionId);
        if (!entry) await reply(userId, '该会话不在未归档普通会话列表中，不能绑定。请从 /list 复制精确 ID。');
        else {
          const already = store.getSession(entry.sessionId);
          await store.bind(entry.sessionId, entry);
          await reply(userId, (already ? '会话已经绑定：' : '已手动绑定：')
            + (entry.title || '未命名会话') + '\n' + entry.sessionId
            + '\n此会话广播默认开启，可发送 /broadcast off ' + entry.sessionId
            + '\n选择回复目标：/session ' + entry.sessionId);
        }
      }
    } else if (command?.kind === 'session-remove') {
      const target = store.getSession(command.sessionId);
      const removed = await store.unbind(command.sessionId);
      await reply(userId, removed
        ? '已解除绑定，后续不再自动绑定该会话：\n' + (target?.title || '未命名会话') + '\n' + command.sessionId
        : '该会话当前未绑定：' + command.sessionId);
    } else if (command?.kind === 'session-clear') {
      const count = await store.unbindAll();
      await reply(userId, count
        ? '已清理 ' + count + ' 个已绑定会话；这些会话不会再次自动绑定。'
        : '当前没有已绑定会话。');
    } else if (command?.kind === 'new-session') {
      try {
        const entry = await createSessionForUser(userId);
        await reply(userId, '已新建 DSH 会话并设为回复目标：\n' + (entry.title || '未命名会话') + '\n' + entry.sessionId);
      } catch (error) {
        log('warn', 'wechat-assistant: new session creation failed: ' + (error?.message ?? error));
        await reply(userId, '新建 DSH 会话失败，当前回复目标未改变。请稍后重试。');
      }
    } else if (command?.kind === 'clear') {
      await store.clear(userId);
      await reply(userId, '已清除当前微信回复路由；其他会话自动广播不受影响');
    } else if (command?.kind === 'session') {
      const target = store.getSession(command.sessionId);
      if (!target || target.archived) {
        await reply(userId, '该会话未绑定或已归档。发送 /list 查找，先用 /session add <会话ID> 绑定。');
      } else {
        await store.set(userId, command.sessionId, { title: target.title, cwd: target.cwd });
        await reply(userId, '已选择回复会话：' + target.title + '\n' + command.sessionId);
      }
    } else if (command?.kind === 'broadcast' || command?.kind === 'broadcast-status') {
      const sessionId = command.sessionId || store.get(userId)?.sessionId;
      const target = sessionId ? store.getSession(sessionId) : null;
      if (!target || target.archived) {
        await reply(userId, '会话未绑定或尚未选择。先发送 /list、/session add <会话ID>，再设置广播。');
      } else if (command.kind === 'broadcast-status') {
        await reply(userId, target.title + '\n' + sessionId + '\n自动广播：' + (target.broadcastEnabled ? '开启' : '关闭'));
      } else {
        const updated = await store.setBroadcast(sessionId, command.enabled);
        await reply(userId, updated.title + '\n' + sessionId + '\n自动广播已' + (updated.broadcastEnabled ? '开启' : '关闭'));
      }
    } else {
      const route = store.get(userId);
      let target = route ? store.getSession(route.sessionId) : null;
      if (!target || target.archived) {
        try {
          const entry = await createSessionForUser(userId);
          target = entry;
          await reply(userId, '当前没有可用回复会话，已自动新建并绑定：\n' + (entry.title || '未命名会话') + '\n' + entry.sessionId);
        } catch (error) {
          log('warn', 'wechat-assistant: automatic new session failed: ' + (error?.message ?? error));
          target = null;
          await reply(userId, '当前没有可用的回复会话，自动新建 DSH 会话也失败了。请稍后重试，或发送 /list 后用 /session <会话ID> 选择已有会话。');
        }
      }
      if (target) await submitPrompt(target.sessionId, text, messageId ? account.botId + ':' + userId + ':' + messageId : undefined);
    }
    // Save the message dedupe marker before the isolated worker can stop
    // the old Desktop; otherwise getUpdates might replay /restart at boot.
    try {
      if (messageId) {
        bridgeState.seenMessageIds = [...bridgeState.seenMessageIds.slice(-999), messageId];
        await writeState(statePath, bridgeState);
      }
    } catch (error) {
      if (restartAction) await writeRestartTicket(restartAction.file, {
        ...restartAction.ticket, phase: 'cancelled',
      }).catch(() => {});
      restartQueued = false;
      throw error;
    }
    if (restartAction) {
      try {
        await desktopRestart.launch(restartAction.file);
        sendLog = [...sendLog, { at: Date.now(), kind: 'desktop-restart', ok: true, phase: 'worker-acknowledged' }]
          .slice(-Math.max(1, rules.sendLogLimit));
        void beginRestartMonitor();
      } catch {
        await writeRestartTicket(restartAction.file, {
          ...restartAction.ticket, phase: 'failed', failureCode: 'restart-launch-failed',
        }).catch(() => {});
        await reply(userId, '一次性重启任务未能确认启动，未执行重启。请查看微信助手重启记录。');
      } finally {
        restartQueued = false;
      }
    }

  }
  async function pollLoop() {
    if (polling || stopped) return;
    polling = true;
    try {
      while (!stopped && account) {        // A successful getUpdates response establishes that the new Host can
        // actually reach WeChat, not merely that Electron created a process.
        let updates;
        try {
          updates = await transport.getUpdates({ token: account.token, baseUrl: account.baseUrl, getUpdatesBuf: bridgeState.getUpdatesBuf, signal: abort.signal });
          pollHealthy = true;
          eventHealth.lastPollOkAt = Date.now();
          eventHealth.lastPollErrorCode = null;
        } catch (error) {
          if (stopped || abort.signal.aborted) break;
          pollHealthy = false;
          eventHealth.lastPollErrorAt = Date.now();
          eventHealth.lastPollErrorCode = /^[a-z0-9-]{1,48}$/iu.test(String(error?.code ?? ''))
            ? error.code : 'unknown';
          log('warn', 'dsh-wechat-allsessions: getUpdates failed [' + eventHealth.lastPollErrorCode + ']');
          if (error?.code === 'stale-token') { await stop(); return; }
          await new Promise(r => setTimeout(r, 3000));
          continue;
        }
        const messages = (Array.isArray(updates?.msgs) ? updates.msgs : []).slice().sort((a, b) => {
          const seq = (m) => Number(m?.seq ?? m?.message_id ?? 0);
          const time = (m) => Number(m?.create_time_ms ?? 0);
          return (Number.isFinite(seq(a)) && Number.isFinite(seq(b)) ? seq(a) - seq(b) : 0)
            || (Number.isFinite(time(a)) && Number.isFinite(time(b)) ? time(a) - time(b) : 0);
        });
        let batchFailed = false;
        for (const message of messages) {
          if (stopped || abort.signal.aborted) { batchFailed = true; break; }
          try { await handleInbound(message); }
          catch (error) {
            batchFailed = true;
            log('warn', 'dsh-wechat-allsessions: inbound failed; cursor retained: ' + (error?.message ?? error));
            break;
          }
        }
        if (batchFailed) {
          if (!stopped && !abort.signal.aborted) await new Promise(r => setTimeout(r, 500));
          continue;
        }
        // A batch is acknowledged only after every inbound event succeeds.
        const nextCursor = updates?.get_updates_buf;
        if (typeof nextCursor === 'string' && nextCursor !== bridgeState.getUpdatesBuf) {
          const previous = bridgeState.getUpdatesBuf;
          bridgeState.getUpdatesBuf = nextCursor;
          try { await writeState(statePath, bridgeState); }
          catch (error) {
            bridgeState.getUpdatesBuf = previous;
            log('warn', 'dsh-wechat-allsessions: cursor persist failed; preserving last known cursor');
            if (!stopped && !abort.signal.aborted) await new Promise(r => setTimeout(r, 500));
            continue;
          }
        }
        if (messages.length === 0 && !abort.signal.aborted) {
          await new Promise(r => setTimeout(r, internals.emptyPollDelayMs ?? 1000));
        }
      }
    } finally { polling = false; pollHealthy = false; }
  }

  function launchPollLoop() {
    if (pollTask || stopped || abort.signal.aborted || !rules.enabled || !account) return;
    if (pollRecoveryTimer) { clearTimeout(pollRecoveryTimer); pollRecoveryTimer = null; }
    const task = pollLoop().catch(() => log('warn', 'wechat-assistant: getUpdates worker exited abnormally'))
      .finally(() => {
        if (pollTask === task) pollTask = null;
        // Unexpected termination retries in one place. Never start two
        // competing getUpdates consumers for the same WeChat account.
        if (!stopped && !abort.signal.aborted && rules.enabled && account) {
          pollRecoveryTimer = setTimeout(() => {
            pollRecoveryTimer = null;
            launchPollLoop();
          }, Math.max(250, internals.pollRecoveryMs ?? 4_000));
          pollRecoveryTimer.unref?.();
        }
      });
    pollTask = task;
  }
  /**
   * Persist a confirmed scan and bring the bridge up on the new account.
   * This is what removes the dependency on an external plugin: the token from
   * the iLink confirmation is written to the Host credential store and the
   * account record to the configured config.json, then start() reads them back
   * through the same path a pre-existing account would use.
   */
  async function bindConfirmedAccount(status) {
    if (!credentials || typeof credentials.set !== 'function') throw new Error('credentials service unavailable');
    const paths = homePaths(rules);
    const { account: record, token } = accountFromConfirmed(status, account?.baseUrl ?? DEFAULT_API_BASE_URL);
    const provisioned = await provisionAccount({ credentials, configPath: paths.accounts, account: record, token });
    log('info', 'dsh-wechat-allsessions: bound WeChat account ' + record.botId);    // Never disrupt an explicitly selected account when another QR is scanned.
    if (rules.activeBotId && rules.activeBotId !== record.botId) {
      return { ...provisioned, connected: false, savedOnly: true };
    }

    // Rebind the running bridge to the freshly written account.
    try {
      if (account) { try { await stop(); } catch { /* best effort */ } }
      await start();
      return { ...provisioned, connected: rules.enabled && !stopped };
    } catch (error) {
      log('warn', 'dsh-wechat-allsessions: account saved but bridge start failed: ' + (error?.message ?? error));
      return { ...provisioned, connected: false, error: error?.message ?? String(error) };
    }
  }

  async function start() {
    if (!credentials || typeof credentials.resolve !== 'function') throw new Error('credentials service unavailable');
    if (pollTask && polling && !stopped && !abort.signal.aborted) return;
    if (pollTask) await pollTask;
    if (abort.signal.aborted) abort = new AbortController();
    stopped = false;
    const paths = homePaths(rules);    pollHealthy = false;
    account = await loadAccount(credentials, paths.accounts, rules.activeBotId);
    statePath = join(paths.state, account.botId, 'allsessions-state.json');
    bridgeState = await readState(statePath);
    await loadLegacyContextTokens(paths);
    await ensureRoutes();
    // History discovery is optional for bridge startup. A temporary Host
    // catalog failure must not strand the WeChat message polling loop.
    await syncSessionInventory().catch(() => log('warn', 'wechat-assistant: initial session directory unavailable'));
    beginInventoryWatch();
    if (rules.enabled && typeof transport.notifyStart === 'function') {
      try {
        await transport.notifyStart({ token: account.token, baseUrl: account.baseUrl, signal: abort.signal });
      } catch (error) {
        // A transient iLink notifyStart failure must never leave an apparently
        // connected account with NO getUpdates loop and NO restart receipt.
        // getUpdates itself retries and handles stale tokens, without creating
        // another poller or another model call.
        const code = /^[a-z0-9-]{1,48}$/i.test(String(error?.code ?? ''))
          ? error.code : 'unknown';
        log('warn', 'dsh-wechat-allsessions: notifyStart failed [' + code
          + ']; continuing to the normal getUpdates loop');
      }
    }
    if (rules.enabled && !stopped && !abort.signal.aborted && internals.autoStart !== false) {
      launchPollLoop();
    }
    if (rules.enabled && !stopped && !abort.signal.aborted) {
      // Restart confirmation requires a successful getUpdates round trip.
      void beginRestartMonitor().catch(() =>
        log('warn', 'wechat-assistant: restart monitor startup failed'));
    }
  }

  const disposers = [];
  const on = (event, fn, options) => { const r = ctx.on(event, fn, options); if (typeof r === 'function') disposers.push(r); };
  on('session/event', (session, event) => {
    eventHealth.seen++;
    eventHealth.lastEventAt = Date.now();
    if (event?.type === 'turn/start') eventHealth.turnStarts++;
    if (event?.type === 'turn/end') {
      eventHealth.turnEnds++;
      eventHealth.lastTurnEndAt = Date.now();
    }
    const record = sessionRecord(session, event);
    if (record.sessionId) {
      void ensureRoutes().then(store => store.syncSessions([record], { trusted: true }))
        .catch(error => log('warn', 'wechat-assistant: bound session metadata sync failed: ' + (error?.message ?? error)));
    }
    void engine.enqueue(session, event);
  }, { global: true });
  if (typeof ctx.on === 'function') {
    const disposeSettings = ctx.on('settings/document-updated', (ns) => {
      if (ns !== name && String(ns ?? '').includes(name) === false) return;
      const fresh = normalizeRules({ ...rules, ...unwrapVolatile(config), ...initialDirect, ...readPersistedConfig(ctx) });
      const changedEnabled = rules.enabled !== fresh.enabled;
      rules = fresh;
      engine.setRules(currentRules());
      if (changedEnabled) log('warn', 'dsh-wechat-allsessions: enabled changed in Host settings; restart Host to apply bridge lifecycle');
    }, { global: true });
    if (typeof disposeSettings === 'function') disposers.push(disposeSettings);
  }

  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['settings'], (sctx) => {
      ctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber));
      // Some Cordis loaders do not surface id-targeted config at apply-time.
      const persisted = readPersistedConfig(ctx);
      if (Object.keys(persisted).length) {
        const wasEnabled = rules.enabled;
        rules = normalizeRules({ ...rules, ...persisted });
        engine.setRules(currentRules());
        if (!wasEnabled && rules.enabled && internals.autoStart !== false && !account) {
          void start().catch(error => log('warn', 'dsh-wechat-allsessions: delayed startup failed: ' + (error?.message ?? error)));
        }
      }
    }); }
    catch (error) { log('warn', 'settings registration deferred: ' + (error?.message ?? error)); }
  }

  const webServer = internals.webServer ?? ctx.get?.('webServer');
  if (webServer?.register) {
    const register = (path, handler) => { const d = webServer.register({ kind: 'exact', path, handler }); if (typeof d === 'function') disposers.push(d); };
    const loopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress ?? '');
    const base = '/plugins/' + name;
    register(base + '/config', async (req, res) => {
      if (!loopback(req)) return json(res, 403, { error: 'loopback only' });
      if (req.method === 'GET') return json(res, 200, { ok: true, rules, sendLog });
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const origin = req.headers?.origin;
      if (origin && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(origin)) return json(res, 403, { error: 'cross-origin POST refused' });
      try {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'invalid body' });
        const change = Object.fromEntries(Object.keys(DEFAULT_RULES).filter(k => k in body).map(k => [k, body[k]]));
        if (!Object.keys(change).length) return json(res, 400, { error: 'no known fields' });
        const next = normalizeRules({ ...rules, ...change });
        const lifecycleChanged = rules.enabled !== next.enabled || rules.activeBotId !== next.activeBotId;
        // Persist before changing any live behavior; no false success on failure.
        const saved = await saveConfig(ctx, change);
        rules = next;
        engine.setRules(currentRules());
        return json(res, 200, { ok: true, rules, saved, restartRequired: lifecycleChanged,
          ...(lifecycleChanged ? { warning: 'enabled changed; restart Host to start or stop the WeChat bridge' } : {}) });
      } catch (error) { return json(res, 500, { error: error?.message ?? String(error) }); }
    });
    register(base + '/status', async (req, res) => {
      if (!loopback(req) || req.method !== 'GET') return json(res, 405, { error: 'loopback GET only' });
      const inventory = await syncSessionInventory().catch(() => routes?.listSessions?.() ?? []);
      const recipient = rules.defaultUserId || account?.ownerUserId;
      let accountRoster;
      try { accountRoster = await readAccountRoster(homePaths(rules).accounts, account?.botId ?? '', polling); }
      catch { accountRoster = { accounts: [], savedCount: 0, activeCount: 0, error: 'account-roster-unavailable' }; }
      return json(res, 200, { ok: true, version, enabled: rules.enabled, broadcastAll: rules.broadcastAll,
        connected: Boolean(account), botId: account?.botId ?? null, polling,
        eventHealth: { ...eventHealth, typingActive: typing.activeCount,
          typingLastOkAt: typingHealth.lastOkAt, typingLastErrorAt: typingHealth.lastErrorAt,
          typingLastErrorCode: typingHealth.lastErrorCode, activeTurns: engine.activeTurns },
        typingIndicator: rules.typingIndicator, progressUpdates: rules.progressUpdates,
        accountRoster, inventoryStatus,
        routes: routes?.list?.() ?? [], sessions: inventory.length,
        broadcastReady: Boolean(recipient && contextTokenFor(recipient) && !staleContextUsers.has(recipient)),
        pendingBroadcasts: pendingBroadcasts.length,
        rateLimitedUntil: rateLimitedUntil > Date.now() ? rateLimitedUntil : null,
        rateLimitAttempts,
        sendLog });
    });
    register(base + '/sessions', async (req, res) => {
      if (!loopback(req)) return json(res, 403, { error: 'loopback only' });
      if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const origin = req.headers?.origin;
      if (req.method === 'POST' && origin && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(origin)) {
        return json(res, 403, { error: 'cross-origin POST refused' });
      }
      try {
        // Managing saved bindings must remain available if the full DSH
        // history service is temporarily offline or returns a new shape.
        await syncSessionInventory().catch(() => log('warn', 'wechat-assistant: bound sessions served without a fresh directory'));
        const store = await ensureRoutes();
        if (req.method === 'POST') {
          const body = await readBody(req);
          if (body?.action === 'clear') {
            await store.unbindAll();
          } else if (body?.remove === true && typeof body?.sessionId === 'string') {
            const removed = await store.unbind(body.sessionId);
            if (!removed) return json(res, 404, { error: 'session is not bound' });
          } else {
            if (typeof body?.sessionId !== 'string' || typeof body?.broadcastEnabled !== 'boolean') {
              return json(res, 400, { error: 'sessionId and broadcastEnabled required' });
            }
            const entry = await store.setBroadcast(body.sessionId, body.broadcastEnabled);
            if (!entry) return json(res, 404, { error: 'session does not exist or is archived' });
          }
        }
        return json(res, 200, { ok: true, sessions: store.listSessions(), inventoryStatus });
      } catch (error) { return json(res, 500, { error: error?.message ?? String(error) }); }
    });
    register(base + '/accounts/remove', async (req, res) => {
      if (!loopback(req)) return json(res, 403, { error: 'loopback only' });
      if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
      const origin = req.headers?.origin;
      if (origin && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(origin)) {
        return json(res, 403, { error: 'cross-origin POST refused' });
      }
      let selectionSaved = false;
      let originalSelection = rules.activeBotId;
      let wasLoaded = false;
      try {
        const body = await readBody(req, 16_384);
        const botId = typeof body?.botId === 'string' ? body.botId.trim() : '';
        if (!botId || botId.length > 256) return json(res, 400, { error: 'valid botId required' });
        wasLoaded = Boolean(account && account.botId === botId);
        const needsFallback = rules.activeBotId === botId || (wasLoaded && !rules.activeBotId);
        let selectedFallback = originalSelection;
        const result = await removeSavedAccount({
          configPath: homePaths(rules).accounts, botId,
          onBeforeWrite: async ({ fallbackBotId }) => {
            if (needsFallback) {
              // Persist the next boot choice before removing the old selection.
              await saveConfig(ctx, { activeBotId: fallbackBotId });
              selectionSaved = true;
              selectedFallback = fallbackBotId;
            }
            if (wasLoaded) {
              // A live bot must stop receiving before its binding disappears.
              await stop();
              if (pollTask) await pollTask;
            }
          },
        });
        if (!result.removed) return json(res, 404, { error: 'account not found' });
        if (selectionSaved) {
          rules = normalizeRules({ ...rules, activeBotId: selectedFallback });
          engine.setRules(currentRules());
        }
        if (wasLoaded) {
          account = null;
          bridgeState = null;
          statePath = '';
          legacyContextTokens = Object.create(null);
          if (abort.signal.aborted) abort = new AbortController();
        }
        const roster = await readAccountRoster(homePaths(rules).accounts, account?.botId ?? '', polling);
        return json(res, 200, {
          ok: true, removed: true, remainingCount: result.remainingCount,
          activeBotId: rules.activeBotId, restartRequired: wasLoaded || selectionSaved,
          accountRoster: roster, credentialsPreserved: true,
        });
      } catch (error) {
        if (selectionSaved) {
          try {
            await saveConfig(ctx, { activeBotId: originalSelection });
            rules = normalizeRules({ ...rules, activeBotId: originalSelection });
            engine.setRules(currentRules());
          } catch {
            log('warn', 'wechat-assistant: account removal settings rollback failed; restart required');
          }
        }
        log('warn', 'wechat-assistant: account removal failed (no credentials logged)');
        return json(res, 500, { error: 'account removal failed; binding retained or operation needs restart' });
      }
    });

    register(base + '/login', async (req, res) => {
      if (!loopback(req) || req.method !== 'POST') return json(res, 405, { error: 'loopback POST only' });
      const origin = req.headers?.origin;
      if (origin && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(origin)) return json(res, 403, { error: 'cross-origin POST refused' });
      // Binding is allowed before the bridge is enabled: a scan is how an account
      // comes to exist, so requiring 'enabled' first would deadlock a fresh install.
      try {
        const body = await readBody(req);
        if (body?.qrcode) {
          const status = await transport.pollLogin({ qrcode: body.qrcode, verifyCode: body.verifyCode, signal: abort.signal });
          if (status?.status === 'confirmed') {
            const provisioned = await bindConfirmedAccount(status);
            // Login status contains bot_token: never send that credential to the UI.
            return json(res, 200, { ok: true, status: { status: 'confirmed' },
              bound: { botId: provisioned.botId, connected: provisioned.connected, replaced: provisioned.replaced,
                savedOnly: provisioned.savedOnly === true } });
          }
          return json(res, 200, { ok: true, status });
        }
        const login = await transport.beginLogin({ signal: abort.signal });
        // The iLink API returns only a URL, so render the code locally as SVG.
        // The settings page can then show a scannable image instead of a link.
        let qrImage;
        try { qrImage = login.qrcodeUrl ? 'data:image/svg+xml;base64,' + Buffer.from(qrSvg(login.qrcodeUrl), 'utf8').toString('base64') : undefined; }
        catch (error) { log('warn', 'dsh-wechat-allsessions: local QR render failed: ' + (error?.message ?? error)); }
        return json(res, 200, { ok: true, ...login, ...(qrImage ? { qrImage } : {}), qrBaseUrl: QR_BASE_URL });
      } catch (error) { return json(res, 500, { error: error?.message ?? String(error) }); }
    });
  }

  async function stop() {
    stopped = true;    pollHealthy = false;
    if (rateLimitTimer) { clearTimeout(rateLimitTimer); rateLimitTimer = null; }
    if (pollRecoveryTimer) { clearTimeout(pollRecoveryTimer); pollRecoveryTimer = null; }
    void typing.stopAll();
    clearRestartMonitor();
    if (inventoryTimer) { clearInterval(inventoryTimer); inventoryTimer = null; }
    // Stop the pending long-poll immediately, before notifyStop can take time.
    abort.abort(new Error('plugin stopped'));
    if (account && typeof transport.notifyStop === 'function') {
      try { await transport.notifyStop({ token: account.token, baseUrl: account.baseUrl, signal: AbortSignal.timeout(10_000) }); }
      catch (error) { log('warn', 'dsh-wechat-allsessions: notifyStop failed: ' + (error?.message ?? error)); }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => {
      await stop();
      for (const dispose of disposers) { try { dispose(); } catch { /* best effort */ } }
    }, name + ' lifecycle');
  }

  const handle = {
    get eventHealth() { return { ...eventHealth }; },
    get typingActive() { return typing.activeCount; },
    get rules() { return { ...rules }; },
    get sendLog() { return [...sendLog]; },
    get sessions() { return routes?.listSessions?.() ?? []; },
    refresh(next) { rules = normalizeRules({ ...rules, ...next }); engine.setRules(currentRules()); return rules; },
    get engine() { return engine; },
    get started() { return Boolean(account); },
    start, stop, submitPrompt, handleInbound, syncSessionInventory,
  };
  if (rules.enabled && internals.autoStart !== false) {
    // Discover sessions independently of the WeChat account connection.
    void syncSessionInventory().catch(error => log('warn', 'wechat-assistant: initial sync failed: ' + (error?.message ?? error)));
    beginInventoryWatch();
    void start().catch(error => log('warn', 'dsh-wechat-allsessions: startup failed: ' + (error?.message ?? error)));
  }
  return handle;
}

export default { name, inject, Config, apply };
