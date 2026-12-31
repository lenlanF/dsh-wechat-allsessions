// Native iLink "正在输入" indicator for one explicit WeChat reply route.
// Tickets and context tokens are kept only in memory and never logged.
export function createTypingCoordinator({
  transport, credentialsFor, refreshMs = 6_000, maxDurationMs = 10 * 60_000,
  onError = () => {}, onStatus = () => {},
} = {}) {
  const active = new Map();
  const canType = typeof transport?.getTypingTicket === 'function'
    && typeof transport?.sendTyping === 'function';
  const notifyStatus = (name, sessionId) => { try { onStatus(name, sessionId); } catch { /* best effort */ } };
  async function start(sessionId, userId) {
    if (!canType || typeof sessionId !== 'string' || !sessionId || !userId) return false;
    const existing = active.get(sessionId);
    if (existing && existing.userId === userId) return existing.ready;
    if (existing) await stop(sessionId);
    const credentials = credentialsFor(userId);
    if (!credentials?.token || !credentials?.contextToken) return false;
    const state = { userId, credentials, ticket: null, started: false, refresh: null, expiry: null,
      cancelled: false, inFlight: false, ready: null };
    active.set(sessionId, state);
    state.ready = (async () => {
      try {
        const ticket = await transport.getTypingTicket({
          token: credentials.token, baseUrl: credentials.baseUrl,
          toUserId: userId, contextToken: credentials.contextToken,
          signal: credentials.signal,
        });
        if (active.get(sessionId) !== state || state.cancelled) return false;
        state.ticket = ticket;
        await transport.sendTyping({
          token: credentials.token, baseUrl: credentials.baseUrl,
          toUserId: userId, ticket, typing: true, signal: credentials.signal,
        });
        state.started = true;
        notifyStatus('started', sessionId);
        if (active.get(sessionId) !== state || state.cancelled) return false;
        state.refresh = setInterval(() => {
          if (active.get(sessionId) !== state || state.inFlight || state.cancelled) return;
          state.inFlight = true;
          void transport.sendTyping({
            token: credentials.token, baseUrl: credentials.baseUrl,
            toUserId: userId, ticket, typing: true, signal: credentials.signal,
          }).then(result => {
            if (result?.sent === false) onError('refresh-failed', sessionId);
            else notifyStatus('refresh-ok', sessionId);
          }).catch(error => {
            const code = error?.code === 'stale-token' ? 'stale-token' : 'refresh-failed';
            onError(code, sessionId);
            // The WeChat session expired mid-turn: drop the stale typing state
            // so a fresh inbound context_token can start typing again.
            if (error?.code === 'stale-token' && active.get(sessionId) === state) {
              active.delete(sessionId);
              state.cancelled = true;
              state.started = false;
              clearInterval(state.refresh);
              clearTimeout(state.expiry);
            }
          }).finally(() => { state.inFlight = false; });
        }, Math.max(200, refreshMs));
        state.refresh.unref?.();
        state.expiry = setTimeout(() => { void stop(sessionId); }, Math.max(1_000, maxDurationMs));
        state.expiry.unref?.();
        return true;
      } catch (error) {
        onError(error?.code === 'stale-token' ? 'stale-token' : 'start-failed', sessionId);
        if (active.get(sessionId) === state) active.delete(sessionId);
        return false;
      }
    })();
    return state.ready;
  }
  async function stop(sessionId) {
    const state = active.get(sessionId);
    if (!state) return false;
    active.delete(sessionId);
    state.cancelled = true;
    clearInterval(state.refresh);
    clearTimeout(state.expiry);
    // Wait for the in-flight start response so a late "typing" never outlives
    // the cancellation. Typing cancellation is best effort and non-blocking
    // for the actual DSH final answer.
    await state.ready?.catch(() => {});
    if (state.ticket && state.started) {
      try {
        await transport.sendTyping({
          token: state.credentials.token, baseUrl: state.credentials.baseUrl,
          toUserId: state.userId, ticket: state.ticket, typing: false,
          signal: AbortSignal.timeout(5_000),
        });
      } catch { onError('stop-failed'); }
    }
    return true;
  }
  async function stopAll() {
    await Promise.allSettled([...active.keys()].map(stop));
  }
  return Object.freeze({ start, stop, stopAll, get activeCount() { return active.size; } });
}
