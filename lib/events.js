// DSH Session event observer: final text, recovery after restart, and
// sanitized phase updates. Never forward reasoning tokens or tool arguments.
export function isCompletedTurn(event) {
  const reason = event?.data?.reason;
  return (typeof reason === 'string' ? reason : reason?.kind) === 'completed';
}
export function classifyUserMessage(event, { isImOwned = false } = {}) {
  const source = event?.data?.source;
  if (source?.form === 'notice' || source?.kind === 'schedule' || source?.kind === 'user-question-reply') return 'internal';
  if (source?.kind !== 'user') return 'internal';
  return isImOwned ? 'im' : 'web';
}
export function textFromContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

/** The text the user typed for one user/message event, without tool/context parts. */
export function userMessageText(event) {
  const data = event?.data;
  const content = data?.content ?? data?.message?.content;
  return textFromContent(content);
}

const FAILURE_LABELS = {
  RATE_LIMIT: '模型请求被限流',
  QUOTA: '模型额度不足',
  ACCOUNT_QUOTA: '账户额度不足',
  QUOTA_EXCEEDED: '模型额度不足',
  TIMEOUT: '模型请求超时',
  TRANSPORT: '模型网络连接异常',
  SERVER: '模型服务异常',
  STREAM_CLOSED: '模型连接中断',
  EMPTY_RESPONSE: '模型返回空响应',
  AUTH: '模型认证失败',
  INVALID_CREDENTIAL: '模型凭据无效',
  MISSING_CREDENTIAL: '缺少模型凭据',
  CONTEXT_WINDOW_EXCEEDED: '对话超出模型上下文长度',
  INVALID_REQUEST: '模型请求无效',
  NO_ADAPTER: '没有可用的模型适配器',
  UNKNOWN_MODEL: '模型不可用',
};

/** Strip links and long secret-like tokens from a provider error before it leaves the Host. */
export function sanitizeFailureDetail(value, limit = 160) {
  if (typeof value !== 'string') return '';
  let text = value
    .replace(/https?:\/\/[^\s"'<>]+/giu, '[链接]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, '***')
    .replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}\b/gu, '***')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, '***')
    .replace(/\s+/gu, ' ').trim();
  if (text.length > limit) text = text.slice(0, limit) + '…';
  return text;
}

/** Safe one-line WeChat description of a DSH LLM failure. */
export function formatModelFailure(failure, options = {}) {
  const rawCode = typeof failure?.code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/u.test(failure.code)
    ? failure.code : 'UNKNOWN';
  const code = rawCode.toUpperCase();
  const label = FAILURE_LABELS[code] ?? FAILURE_LABELS[rawCode] ?? '模型执行异常';
  const status = Number.isInteger(failure?.status) ? '，HTTP ' + failure.status : '';
  const detail = sanitizeFailureDetail(failure?.message);
  let text = label + '（' + rawCode + status + '）' + (detail ? '：' + detail : '');
  if (Number.isSafeInteger(options.retry) && options.retry > 0) {
    text += '，正在自动重试'
      + (Number.isSafeInteger(options.maxRetries) ? '（第 ' + options.retry + '/' + options.maxRetries + ' 次）' : '（第 ' + options.retry + ' 次）');
  }
  return text;
}
export class FinalTextAccumulator {
  constructor() { this.steps = new Map(); this.legacy = ''; }
  clear() { this.steps.clear(); this.legacy = ''; }
  appendDelta(step, index, text) {
    if (!text) return;
    const s = Number.isSafeInteger(step) ? step : 0;
    const i = Number.isSafeInteger(index) ? index : 0;
    this.legacy = '';
    const parts = this.steps.get(s) ?? new Map();
    parts.set(i, (parts.get(i) ?? '') + text);
    this.steps.set(s, parts);
  }
  setCanonical(step, text) {
    if (!text || !text.trim()) return;
    if (!Number.isSafeInteger(step)) { this.steps.clear(); this.legacy = text.trim(); return; }
    this.legacy = '';
    this.steps.set(step, new Map([[0, text.trim()]]));
  }
  get text() {
    if (this.steps.size === 0) return this.legacy;
    return [...this.steps.entries()].sort(([a], [b]) => a - b)
      .map(([, parts]) => [...parts.entries()].sort(([a], [b]) => a - b).map(([, t]) => t).join('\n').trim())
      .filter(Boolean).join('\n\n');
  }
}
export function accumulateFinalText(acc, event) {
  if (event.type === 'tool/call') acc.clear();
  else if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'text-delta') {
    acc.appendDelta(event.data.step, event.data.chunk.index, event.data.chunk.text);
  } else if (event.type === 'assistant/message') {
    const content = event.data?.message?.content;
    const text = textFromContent(content);
    if (!text || (Array.isArray(content) && content.some(p => p?.type === 'tool-call'))) acc.clear();
    else acc.setCanonical(event.data.step, text);
  }
}
export function createTurnTracker({ isImOwned = () => false } = {}) {
  const turns = new Map();
  const begin = (sessionId, event) => {
    const turn = event?.data?.turn;
    if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(turn)) return null;
    const state = { turn, origin: null, sawInternal: false, accumulator: new FinalTextAccumulator() };
    turns.set(sessionId, state);
    return state;
  };
  return Object.freeze({
    start: begin,
    userMessage(sessionId, event) {
      if (event?.surfaceOp !== 'append') return null;
      // A process may restart after turn/start was committed. A user message
      // with an explicit turn can safely initialize its local tracker.
      const state = turns.get(sessionId) ?? begin(sessionId, event);
      if (!state || event?.data?.turn !== undefined && event.data.turn !== state.turn) return null;
      const origin = classifyUserMessage(event, { isImOwned: isImOwned(event?.data?.source?.rpcId) });
      if (origin === 'internal') state.sawInternal = true;
      else if (origin === 'im' || state.origin === null) state.origin = origin;
      return { state, origin, text: origin === 'internal' ? '' : userMessageText(event) };
    },
    content(sessionId, event) {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return;
      if (event.data?.interrupted === true) return;
      let state = turns.get(sessionId);
      // Canonical assistant/message events carry a turn even when a previous
      // process owned the start; never synthesize from a turnless token chunk.
      if (!state && event.type === 'assistant/message') state = begin(sessionId, event);
      if (!state) return;
      if (event.data?.turn !== undefined && event.data.turn !== state.turn) return;
      if (['assistant/message', 'assistant/chunk', 'tool/call'].includes(event.type)) accumulateFinalText(state.accumulator, event);
    },
    end(sessionId, event) {
      const state = turns.get(sessionId);
      if (!state || event?.data?.turn !== state.turn) return null;
      turns.delete(sessionId);
      return {
        sessionId, turn: state.turn,
        origin: state.origin ?? (state.sawInternal ? 'internal' : null),
        text: state.accumulator.text, completed: isCompletedTurn(event),
        reason: event?.data?.reason,
      };
    },
    get size() { return turns.size; },
    get sessionIds() { return [...turns.keys()]; },
  });
}
// On a restart boundary, turn/end may arrive without turn/start or even
// without assistant/message. Recover only from the subject Session's own
// bounded event tail; this never generates a model request or crosses Sessions.
export function recoverTurnFromSession(session, endEvent, isImOwned = () => false) {
  const turn = endEvent?.data?.turn;
  const sessionId = session?.id ?? session?.sessionId;
  if (!sessionId || !Number.isSafeInteger(turn)) return null;
  let history;
  try { history = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events; }
  catch { return null; }
  if (!Array.isArray(history)) return null;
  const relevant = history.slice(-512).filter(e => e?.data?.turn === turn);
  if (!relevant.some(e => e.type === 'assistant/message')) return null;
  const tracker = createTurnTracker({ isImOwned });
  tracker.start(sessionId, { data: { turn } });
  for (const item of relevant) {
    if (item.type === 'user/message') tracker.userMessage(sessionId, item);
    if (['assistant/message', 'assistant/chunk', 'tool/call'].includes(item.type))
      tracker.content(sessionId, item);
  }
  return tracker.end(sessionId, endEvent);
}
export function createBroadcastEngine({
  rules, describeSession, isImOwned = () => false, send, onLog = () => {},
  logger, shouldSkip = async () => false, onProgress = null, onTurnEnd = () => {},
} = {}) {
  const tracker = createTurnTracker({ isImOwned });
  let current = rules;
  const tails = new Map();
  // All outbound notices/final replies share one FIFO queue so concurrent
  // sessions broadcast in the order their results complete.
  let deliveryTail = Promise.resolve();
  const enqueueDelivery = (task) => {
    const next = deliveryTail.catch(() => undefined).then(task);
    deliveryTail = next.catch(() => undefined);
    return next;
  };
  const activity = new Map();
  const retryNotified = new Map();
  const endedTurns = new Map();
  const log = (level, msg) => { try { logger?.[level]?.(msg); } catch { /* optional */ } };
  const setRules = (next) => { current = next; };
  const record = (sessionId, turn, ok, reason, extra = {}) => onLog({
    at: Date.now(), sessionId, turn, ok, reason, ...extra,
  });
  async function progress(session, event, stage, extra = {}) {
    if (typeof onProgress !== 'function' || !current.enabled) return;
    const sessionId = session?.id ?? session?.sessionId;
    const turn = extra.turn ?? event?.data?.turn;
    if (!sessionId || !Number.isSafeInteger(turn)) return;
    let state = activity.get(sessionId);
    if (!state || state.turn !== turn) {
      state = { turn, announced: false };
      activity.set(sessionId, state);
    }
    if (state.announced) return;
    // Announce on the first real user message of the turn (including its text).
    // Internal context messages are ignored here; turns without a user message
    // still announce once when the first thinking/tool/assistant content arrives.
    if (stage === 'message') {
      if (extra.origin === 'internal') return;
    } else if (!['started', 'thinking', 'tool', 'content'].includes(stage)) return;
    state.announced = true;
    try {
      const context = { sessionId, ...(await describeSession(session)) };
      if (context.isSubagent || await shouldSkip(context)) return;
      const update = { stage: 'started', turn };
      if (typeof extra.message === 'string' && extra.message.trim()) update.message = extra.message.trim();
      await onProgress(context, update);
    } catch { log('warn', 'wechat-allsessions: sanitized progress failed'); }
  }
  async function deliverNotice(session, sessionId, turn, text, logReason) {
    let context;
    try { context = { sessionId, ...(await describeSession(session)) }; }
    catch {
      record(sessionId, turn, false, 'session-metadata-unavailable');
      log('warn', 'wechat-allsessions: session metadata unavailable');
      return;
    }
    if (context.isSubagent && !current.includeSubagents) {
      record(sessionId, turn, false, 'subagent-disabled');
      return;
    }
    try {
      if (await shouldSkip(context)) {
        record(sessionId, turn, false, 'broadcast-not-eligible');
        return;
      }
      const message = current.buildMessage(context, text);
      const result = await send(context, message);
      const reason = result?.sent === false ? String(result.reason ?? 'send-refused') : logReason;
      record(sessionId, turn, result?.sent !== false, reason);
      if (result?.sent === false) log('warn', 'wechat-allsessions: notice send refused');
    } catch (error) {
      const reason = /^[a-z0-9-]{1,48}$/iu.test(String(error?.code ?? '')) ? error.code : 'send-failed';
      const providerCode = error?.status === undefined ? undefined : String(error.status);
      record(sessionId, turn, false, reason, providerCode ? { providerCode } : {});
      log('warn', 'wechat-allsessions: notice send failed [' + reason + ']');
    }
  }
  async function deliverTurn(session, turn) {
    const sessionId = session?.id ?? session?.sessionId;
    if (!current.enabled) return;
    if ((turn.origin === 'im' || turn.origin === 'internal') && !current.includeInternal) {
      record(sessionId, turn.turn, false, 'origin-disabled');
      return;
    }
    if (!turn.completed) {
      if (turn.reason && typeof turn.reason === 'object' && turn.reason.kind === 'error') {
        await deliverNotice(session, sessionId, turn.turn,
          '⚠️ ' + formatModelFailure(turn.reason.error), 'error-notice');
        return;
      }
      record(sessionId, turn.turn, false, 'not-completed');
      return;
    }
    if (!turn.text) {
      record(sessionId, turn.turn, false, 'no-final-text');
      return;
    }
    let context;
    try { context = { sessionId, ...(await describeSession(session, turn)) }; }
    catch { record(sessionId, turn.turn, false, 'session-metadata-unavailable');
      log('warn', 'wechat-allsessions: session metadata unavailable'); return; }
    if (context.isSubagent && !current.includeSubagents) {
      record(sessionId, turn.turn, false, 'subagent-disabled');
      return;
    }
    try {
      if (await shouldSkip(context, turn)) {
        record(sessionId, turn.turn, false, 'broadcast-not-eligible');
        return;
      }
      const text = current.buildMessage(context, turn.text);
      const result = await send(context, text);
      const reason = result?.sent === false ? String(result.reason ?? 'send-refused') : null;
      record(sessionId, turn.turn, result?.sent !== false, reason);
      if (result?.sent === false) log('warn', 'wechat-allsessions: send refused');
    } catch (error) {
      const reason = /^[a-z0-9-]{1,48}$/iu.test(String(error?.code ?? '')) ? error.code : 'send-failed';
      const providerCode = error?.status === undefined ? undefined : String(error.status);
      record(sessionId, turn.turn, false, reason, providerCode ? { providerCode } : {});
      log('warn', 'wechat-allsessions: send failed [' + reason + ']');
    }
  }
  function enqueue(session, event) {
    const key = session?.id ?? session?.sessionId ?? session;
    const previous = tails.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      if (!current.enabled || !event || typeof event !== 'object') return;
      const sessionId = session?.id ?? session?.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) return;
      if (event.type === 'turn/start') {
        tracker.start(sessionId, event);
        return;
      }
      if (event.type === 'user/message') {
        const info = tracker.userMessage(sessionId, event);
        if (info && info.origin !== 'internal') {
          await progress(session, event, 'message', {
            turn: info.state.turn, message: info.text, origin: info.origin,
          });
        }
        return;
      }
      if (event.type === 'llm/retry') {
        const failure = event.data?.failure;
        const code = typeof failure?.code === 'string' ? failure.code.toUpperCase() : '';
        if (!['RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA', 'QUOTA_EXCEEDED'].includes(code)) return;
        const turnNumber = event.data?.turn;
        const key = sessionId + ':' + String(turnNumber);
        if (retryNotified.get(sessionId) === key) return;
        retryNotified.set(sessionId, key);
        if (retryNotified.size > 512) retryNotified.delete(retryNotified.keys().next().value);
        await enqueueDelivery(() => deliverNotice(session, sessionId, turnNumber,
          '⚠️ ' + formatModelFailure(failure, { retry: event.data?.retry, maxRetries: event.data?.maxRetries }),
          'retry-notice'));
        return;
      }
      if (['assistant/message', 'assistant/chunk', 'tool/call'].includes(event.type)) {
        tracker.content(sessionId, event);
        if (event.type === 'tool/call') await progress(session, event, 'tool');
        else if (event.type === 'assistant/chunk'
          && ['reasoning-delta', 'thinking-delta'].includes(event.data?.chunk?.type))
          await progress(session, event, 'thinking');
        else if (event.type === 'assistant/message' || event.type === 'assistant/chunk')
          await progress(session, event, 'content');
        return;
      }
      if (event.type === 'tool/result') return;
      if (event.type !== 'turn/end') return;
      const ended = endedTurns.get(sessionId);
      if (ended === event.data?.turn) return;
      endedTurns.set(sessionId, event.data?.turn);
      if (endedTurns.size > 512) endedTurns.delete(endedTurns.keys().next().value);
      activity.delete(sessionId);
      try { onTurnEnd(sessionId, event); } catch { /* non-critical */ }
      const turn = tracker.end(sessionId, event) ?? recoverTurnFromSession(session, event, isImOwned);
      if (!turn) {
        record(sessionId, event.data?.turn ?? null, false, 'turn-state-unavailable');
        return;
      }
      await enqueueDelivery(() => deliverTurn(session, turn));
    }).catch(() => log('warn', 'wechat-allsessions: event handling failed'))
      .finally(() => { if (tails.get(key) === next) tails.delete(key); });
    tails.set(key, next);
    return next;
  }
  return Object.freeze({ enqueue, setRules, deliverTurn, get pending() { return tails.size; },
    get activeTurns() { return tracker.size; }, get activeSessionIds() { return tracker.sessionIds; } });
}
