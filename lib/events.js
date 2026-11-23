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
      if (event?.surfaceOp !== 'append') return;
      // A process may restart after turn/start was committed. A user message
      // with an explicit turn can safely initialize its local tracker.
      const state = turns.get(sessionId) ?? begin(sessionId, event);
      if (!state || event?.data?.turn !== undefined && event.data.turn !== state.turn) return;
      const origin = classifyUserMessage(event, { isImOwned: isImOwned(event?.data?.source?.rpcId) });
      if (origin === 'internal') state.sawInternal = true;
      else if (origin === 'im' || state.origin === null) state.origin = origin;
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
      };
    },
    get size() { return turns.size; },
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
  const activity = new Map();
  const endedTurns = new Map();
  const log = (level, msg) => { try { logger?.[level]?.(msg); } catch { /* optional */ } };
  const setRules = (next) => { current = next; };
  const record = (sessionId, turn, ok, reason) => onLog({
    at: Date.now(), sessionId, turn, ok, reason,
  });
  async function progress(session, event, stage) {
    if (typeof onProgress !== 'function' || !current.enabled) return;
    const sessionId = session?.id ?? session?.sessionId;
    const turn = event?.data?.turn;
    if (!sessionId || !Number.isSafeInteger(turn)) return;
    let state = activity.get(sessionId);
    if (!state || state.turn !== turn) {
      state = { turn, count: 0, tools: 0, lastAt: 0, lastStage: '' };
      activity.set(sessionId, state);
    }
    if (stage === 'tool') state.tools++;
    const now = Date.now();
    const significant = stage === 'started' || (stage === 'tool' && state.lastStage !== 'tool');
    if (state.count >= 5 || (state.count && now - state.lastAt < 12_000 && !significant)) return;
    if (state.count && now - state.lastAt < 2_000 && stage !== 'tool') return;
    state.count++;
    state.lastAt = now;
    state.lastStage = stage;
    try {
      const context = { sessionId, ...(await describeSession(session)) };
      if (context.isSubagent || await shouldSkip(context)) return;
      await onProgress(context, { stage, turn, tools: state.tools });
    } catch { log('warn', 'wechat-allsessions: sanitized progress failed'); }
  }
  async function deliverTurn(session, turn) {
    const sessionId = session?.id ?? session?.sessionId;
    if (!current.enabled) return;
    if (!turn.completed || !turn.text) {
      record(sessionId, turn.turn, false, !turn.completed ? 'not-completed' : 'no-final-text');
      return;
    }
    if ((turn.origin === 'im' || turn.origin === 'internal') && !current.includeInternal) {
      record(sessionId, turn.turn, false, 'origin-disabled');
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
      record(sessionId, turn.turn, false, reason);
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
        await progress(session, event, 'started');
        return;
      }
      if (event.type === 'user/message') { tracker.userMessage(sessionId, event); return; }
      if (['assistant/message', 'assistant/chunk', 'tool/call'].includes(event.type)) {
        tracker.content(sessionId, event);
        if (event.type === 'tool/call') await progress(session, event, 'tool');
        else if (event.type === 'assistant/chunk'
          && ['reasoning-delta', 'thinking-delta'].includes(event.data?.chunk?.type))
          await progress(session, event, 'thinking');
        return;
      }
      if (event.type === 'tool/result') { await progress(session, event, 'tool-result'); return; }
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
      await deliverTurn(session, turn);
    }).catch(() => log('warn', 'wechat-allsessions: event handling failed'))
      .finally(() => { if (tails.get(key) === next) tails.delete(key); });
    tails.set(key, next);
    return next;
  }
  return Object.freeze({ enqueue, setRules, deliverTurn, get pending() { return tails.size; },
    get activeTurns() { return tracker.size; } });
}
