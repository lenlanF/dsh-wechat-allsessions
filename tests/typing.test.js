import test from 'node:test';
import assert from 'node:assert/strict';
import { createTypingCoordinator } from '../lib/typing.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
test('native typing starts, refreshes, cancels once and never leaks tickets to logs', async () => {
  const calls = [];
  const issues = [];
  const transport = {
    async getTypingTicket({ toUserId, contextToken }) {
      assert.equal(toUserId, 'owner');
      assert.equal(contextToken, 'CONTEXT_PRIVATE');
      return 'TICKET_PRIVATE';
    },
    async sendTyping({ toUserId, ticket, typing }) {
      assert.equal(toUserId, 'owner');
      assert.equal(ticket, 'TICKET_PRIVATE');
      calls.push(typing);
      return { sent: true };
    },
  };
  const typing = createTypingCoordinator({
    transport, credentialsFor: () => ({ token: 'TOKEN_PRIVATE', contextToken: 'CONTEXT_PRIVATE' }),
    refreshMs: 200, maxDurationMs: 1000, onError: error => issues.push(error),
  });
  assert.equal(await typing.start('s1', 'owner'), true);
  assert.equal(await typing.start('s1', 'owner'), true);
  assert.equal(typing.activeCount, 1);
  await sleep(225);
  assert.ok(calls.filter(Boolean).length >= 2, 'typing refresh must be sent');
  assert.equal(await typing.stop('s1'), true);
  assert.equal(await typing.stop('s1'), false);
  assert.equal(calls.at(-1), false);
  assert.equal(calls.filter(x => x === false).length, 1);
  assert.equal(typing.activeCount, 0);
  assert.deepEqual(issues, []);
});
test('in-flight getconfig after turn completion cannot resurrect typing', async () => {
  let resolveTicket;
  const calls = [];
  const typing = createTypingCoordinator({
    transport: {
      getTypingTicket: () => new Promise(resolve => { resolveTicket = resolve; }),
      async sendTyping({ typing: active }) { calls.push(active); },
    },
    credentialsFor: () => ({ token: 'secret', contextToken: 'secret-context' }),
  });
  const pending = typing.start('s1', 'owner');
  const cancelled = typing.stop('s1');
  resolveTicket('late-ticket');
  assert.equal(await pending, false);
  assert.equal(await cancelled, true);
  assert.deepEqual(calls, [], 'a late ticket cannot restart typing after stop');
  assert.equal(typing.activeCount, 0);
});
test('typing gracefully disables when provider lacks the feature or context token', async () => {
  const legacy = createTypingCoordinator({ transport: {}, credentialsFor: () => ({ token: 'token' }) });
  assert.equal(await legacy.start('s1', 'owner'), false);
  const missing = createTypingCoordinator({ transport: {
    getTypingTicket: async () => { throw new Error('must not call'); },
    sendTyping: async () => { throw new Error('must not call'); },
  }, credentialsFor: () => ({ token: 'token', contextToken: '' }) });
  assert.equal(await missing.start('s1', 'owner'), false);
  assert.equal(missing.activeCount, 0);
});
test('typing startup and cancelled backend requests fail closed', async () => {
  const errors = [];
  const typing = createTypingCoordinator({
    transport: {
      getTypingTicket: async () => { throw new Error('PRIVATE_URL_AND_TOKEN'); },
      sendTyping: async () => {},
    },
    credentialsFor: () => ({ token: 'token', contextToken: 'context' }),
    onError: code => errors.push(code),
  });
  assert.equal(await typing.start('s1', 'owner'), false);
  assert.deepEqual(errors, ['start-failed']);
  assert.equal(typing.activeCount, 0);
});
