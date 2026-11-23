import test from 'node:test';
import assert from 'node:assert/strict';
import { createBroadcastEngine, createTurnTracker, accumulateFinalText, FinalTextAccumulator } from '../lib/events.js';

const session = { id: 's1', header: { cwd: 'D:/x' } };
const ev = (type, data = {}, surfaceOp) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}) });
test('final text keeps only the answer after the last tool call', () => {
  const a = new FinalTextAccumulator();
  accumulateFinalText(a, ev('assistant/message', { step: 1, message: { content: [{ type: 'text', text: 'before' }] } }));
  accumulateFinalText(a, ev('tool/call', { step: 2 }));
  accumulateFinalText(a, ev('assistant/message', { step: 3, message: { content: [{ type: 'text', text: 'final' }] } }));
  assert.equal(a.text, 'final');
});
test('engine broadcasts a completed web turn and rejects IM turns', async () => {
  const sent = [];
  const logs = [];
  const engine = createBroadcastEngine({ rules: { enabled: true, includeInternal: false, includeSubagents: false, buildMessage: (c, t) => t }, describeSession: async () => ({ cwd: 'D:/x', title: 'T' }), isImOwned: (rpcId) => typeof rpcId === 'string' && rpcId.startsWith('wechat-allsessions-'), send: async (c, t) => { sent.push(t); return { sent: true }; }, onLog: (e) => logs.push(e) });
  await engine.enqueue(session, ev('turn/start', { turn: 1 }));
  await engine.enqueue(session, ev('user/message', { source: { kind: 'user', rpcId: 'web-1' } }, 'append'));
  await engine.enqueue(session, ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'answer' }] } }, 'append'));
  await engine.enqueue(session, ev('turn/end', { turn: 1, reason: 'completed' }));
  assert.deepEqual(sent, ['answer']);
  sent.length = 0;
  await engine.enqueue(session, ev('turn/start', { turn: 2 }));
  await engine.enqueue(session, ev('user/message', { source: { kind: 'user', rpcId: 'wechat-allsessions-x' } }, 'append'));
  await engine.enqueue(session, ev('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'im' }] } }, 'append'));
  await engine.enqueue(session, ev('turn/end', { turn: 2, reason: 'completed' }));
  assert.equal(sent.length, 0);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].ok, true);
  assert.equal(logs[1].reason, 'origin-disabled');
});
test('WeChat-origin completed replies broadcast when includeInternal is enabled', async () => {
  const sent = [];
  const engine = createBroadcastEngine({
    rules: { enabled: true, includeInternal: true, includeSubagents: true, buildMessage: (c, t) => t },
    describeSession: async () => ({ title: '微信助手回复' }),
    isImOwned: rpcId => rpcId?.startsWith('wechat-allsessions-'),
    send: async (_context, value) => { sent.push(value); return { sent: true }; },
  });
  await engine.enqueue(session, ev('turn/start', { turn: 3 }));
  await engine.enqueue(session, ev('user/message', { source: { kind: 'user', rpcId: 'wechat-allsessions-example' } }, 'append'));
  await engine.enqueue(session, ev('assistant/message', { turn: 3, step: 1, message: { content: [{ type: 'text', text: '微信里的回答' }] } }, 'append'));
  await engine.enqueue(session, ev('turn/end', { turn: 3, reason: 'completed' }));
  assert.deepEqual(sent, ['微信里的回答']);
});

test('restarted Host reconstructs final response from the bound session tail and de-duplicates end events', async () => {
  const sent = [];
  const session = { id: 'restart-bound', header: { cwd: 'E:/Temp', title: '已绑定会话' },
    events: [
      ev('turn/start', { turn: 9 }),
      ev('user/message', { turn: 9, source: { kind: 'user' } }, 'append'),
      ev('assistant/message', { turn: 9, step: 0,
        message: { content: [{ type: 'text', text: '恢复后的最终回答' }] } }, 'append'),
      ev('turn/end', { turn: 9, reason: { kind: 'completed' } }),
    ],
  };
  const logs = [];
  const make = () => createBroadcastEngine({
    rules: { enabled: true, includeInternal: true, includeSubagents: false,
      buildMessage: (_c, t) => t },
    describeSession: async () => ({ title: '已绑定会话' }),
    send: async (_c, text) => { sent.push(text); return { sent: true }; },
    onLog: e => logs.push(e),
  });
  const engine = make(); // new instance has no turn/start in memory
  await engine.enqueue(session, session.events.at(-1));
  await engine.enqueue(session, session.events.at(-1)); // accidental duplicate
  assert.deepEqual(sent, ['恢复后的最终回答']);
  assert.deepEqual(logs.map(e => e.ok), [true]);
  const afterAnotherRestart = make();
  await afterAnotherRestart.enqueue(session, ev('turn/start', { turn: 10 }));
  await afterAnotherRestart.enqueue(session, ev('user/message', {
    turn: 10, source: { kind: 'user' },
  }, 'append'));
  await afterAnotherRestart.enqueue(session, ev('assistant/message', {
    turn: 10, step: 0, message: { content: [{ type: 'text', text: '第二次启动后的新回复' }] },
  }, 'append'));
  await afterAnotherRestart.enqueue(session, ev('turn/end', { turn: 10, reason: 'completed' }));
  assert.deepEqual(sent, ['恢复后的最终回答', '第二次启动后的新回复']);
});

test('progress broadcasts only safe phase labels, never reasoning, tool args, token or result', async () => {
  const messages = [];
  const completed = [];
  const engine = createBroadcastEngine({
    rules: { enabled: true, includeInternal: true, includeSubagents: false,
      buildMessage: (_c, t) => t },
    describeSession: async () => ({ title: 'Project' }),
    shouldSkip: async () => false,
    onProgress: async (_context, update) => { messages.push(update); },
    onTurnEnd: sessionId => completed.push(sessionId),
    send: async (_c, text) => { completed.push(text); return { sent: true }; },
  });
  await engine.enqueue(session, ev('turn/start', { turn: 20 }));
  await engine.enqueue(session, ev('user/message', { turn: 20,
    source: { kind: 'user' } }, 'append'));
  await engine.enqueue(session, ev('assistant/chunk', { turn: 20, step: 0,
    chunk: { type: 'thinking-delta', text: 'PRIVATE_CHAIN_OF_THOUGHT' } }));
  await engine.enqueue(session, ev('tool/call', {
    turn: 20, name: 'shell', arguments: 'PRIVATE_TOKEN_AND_COMMAND',
  }));
  await engine.enqueue(session, ev('tool/result', { turn: 20,
    message: { content: 'SECRET_TOOL_OUTPUT' } }, 'append'));
  await engine.enqueue(session, ev('assistant/message', {
    turn: 20, step: 2, message: { content: [{ type: 'text', text: '安全的最终结果' }] },
  }, 'append'));
  await engine.enqueue(session, ev('turn/end', { turn: 20, reason: 'completed' }));
  assert.ok(messages.some(m => m.stage === 'started'));
  assert.ok(messages.some(m => m.stage === 'tool'));
  assert.ok(messages.length <= 5);
  const serialized = JSON.stringify(messages);
  assert.doesNotMatch(serialized, /PRIVATE|SECRET|CHAIN|TOKEN|COMMAND|shell/);
  assert.deepEqual(completed, ['s1', '安全的最终结果']);
});
test('engine absorbs describeSession failures', async () => {
  const warnings = [];
  const engine = createBroadcastEngine({ rules: { enabled: true, buildMessage: (c, t) => t }, describeSession: async () => { throw new Error('boom'); }, send: async () => ({ sent: true }), logger: { warn: (t) => warnings.push(t) } });
  const unhandled = [];
  const handler = (r) => unhandled.push(r);
  process.on('unhandledRejection', handler);
  await engine.enqueue(session, ev('turn/start', { turn: 1 }));
  await engine.enqueue(session, ev('user/message', { source: { kind: 'user' } }, 'append'));
  await engine.enqueue(session, ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'x' }] } }, 'append'));
  await engine.enqueue(session, ev('turn/end', { turn: 1, reason: 'completed' }));
  await new Promise(setImmediate);
  process.off('unhandledRejection', handler);
  assert.equal(unhandled.length, 0);
  assert.ok(warnings.some(w => w.includes('session metadata unavailable')));
  assert.ok(warnings.every(w => !w.includes('boom')));
});
