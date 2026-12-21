import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { capabilitiesFor, failureEvent, normalizeBackendState, parseCommandLine } from '../src/protocol/validate.js';

const base = { protocol: 'botmux.remote-runner', version: 1 };

test('parses a valid hello and keeps unknown-but-valid capabilities', () => {
  const parsed = parseCommandLine(JSON.stringify({ ...base, type: 'hello', requestId: 'h1', sessionId: 's1', requiredCapabilities: ['start', 'turn'], optionalCapabilities: ['future_thing'] }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.command.type, 'hello');
  if (parsed.command.type !== 'hello') return;
  assert.deepEqual(parsed.command.requiredCapabilities, ['start', 'turn']);
  assert.deepEqual(parsed.command.optionalCapabilities, ['future_thing']);
});

test('rejects wrong protocol, version and requestId shapes', () => {
  assert.equal(parseCommandLine(JSON.stringify({ ...base, protocol: 'other', type: 'hello', requestId: 'h1', sessionId: 's', requiredCapabilities: [] })).ok, false);
  assert.equal(parseCommandLine(JSON.stringify({ ...base, version: 2, type: 'hello', requestId: 'h1', sessionId: 's', requiredCapabilities: [] })).ok, false);
  assert.equal(parseCommandLine(JSON.stringify({ ...base, type: 'hello', requestId: 'bad id!', sessionId: 's', requiredCapabilities: [] })).ok, false);
  assert.equal(parseCommandLine('not json').ok, false);
});

test('rejects unknown command types and malformed turn fields', () => {
  const unknown = parseCommandLine(JSON.stringify({ ...base, type: 'teleport', requestId: 'r1' }));
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, 'unknown_command');
  const badTurn = parseCommandLine(JSON.stringify({ ...base, type: 'turn', requestId: 'r2', turnId: '', content: 'hi' }));
  assert.equal(badTurn.ok, false);
});

test('resume requires a valid orca backend state', () => {
  const state = { version: 1, provider: 'orca', generation: 3, remoteSessionId: 'wt-1', agentThreadId: 'orca_session_id:abc' };
  const ok = parseCommandLine(JSON.stringify({ ...base, type: 'resume', requestId: 'r3', sessionId: 's', cwd: '/tmp', state }));
  assert.equal(ok.ok, true);
  const wrongProvider = parseCommandLine(JSON.stringify({ ...base, type: 'resume', requestId: 'r3', sessionId: 's', cwd: '/tmp', state: { ...state, provider: 'other' } }));
  assert.equal(wrongProvider.ok, false);
  const badGeneration = parseCommandLine(JSON.stringify({ ...base, type: 'resume', requestId: 'r3', sessionId: 's', cwd: '/tmp', state: { ...state, generation: -1 } }));
  assert.equal(badGeneration.ok, false);
});

test('backend state validation mirrors the host rules', () => {
  assert.ok(normalizeBackendState({ version: 1, provider: 'orca', generation: 1 }));
  assert.equal(normalizeBackendState({ version: 1, provider: 'orca', generation: 1, remoteSessionId: 'bad id!' }), undefined);
  assert.equal(normalizeBackendState({ version: 1, provider: 'orca', generation: 1, providerState: { deep: undefined } }), undefined);
  assert.equal(normalizeBackendState({ version: 1, provider: 'orca', generation: 1.5 }), undefined);
});

test('failure events only carry host-safe codes', () => {
  const event = failureEvent({ requestId: 'r', turnId: 't', code: 'turn_timeout', message: 'slow', status: 'ambiguous', retryable: true });
  assert.equal(event.type, 'failure');
  assert.equal(event.status, 'ambiguous');
  assert.throws(() => failureEvent({ code: 'Bad Code', message: 'x', status: 'failed', retryable: false }));
});

test('cancel is only advertised where a stop can be proven', () => {
  assert.ok(capabilitiesFor('terminal').includes('cancel'));
  assert.ok(!capabilitiesFor('chat').includes('cancel'));
  assert.ok(!capabilitiesFor('terminal', 'bot-chat').includes('cancel'));
  for (const capability of ['start', 'resume', 'turn', 'detach', 'reattach', 'status']) {
    assert.ok(capabilitiesFor('chat').includes(capability));
    assert.ok(capabilitiesFor('terminal', 'bot-chat').includes(capability));
  }
});

test('turn accepts optional trustedCaller and rejects a malformed one', () => {
  const ok = parseCommandLine(JSON.stringify({
    ...base,
    type: 'turn',
    requestId: 'r4',
    turnId: 'turn-4',
    content: 'hello',
    trustedCaller: { requestUserOpenId: 'ou_test', senderType: 'user' },
  }));
  assert.equal(ok.ok, true);
  if (ok.ok && ok.command.type === 'turn') {
    assert.equal(ok.command.trustedCaller?.requestUserOpenId, 'ou_test');
    assert.equal(ok.command.trustedCaller?.senderType, 'user');
  }
  const bad = parseCommandLine(JSON.stringify({
    ...base,
    type: 'turn',
    requestId: 'r5',
    turnId: 'turn-5',
    content: 'hello',
    trustedCaller: { senderType: 'robot' },
  }));
  assert.equal(bad.ok, false);
});

test('bot-chat config requires ORCA_BRIDGE_BOT and keeps agent as the default target', () => {
  const agent = loadConfig({ HOME: '/tmp/bridge-home' });
  assert.equal(agent.target, 'agent');
  assert.equal(agent.botName, undefined);
  assert.throws(() => loadConfig({ HOME: '/tmp/bridge-home', ORCA_BRIDGE_TARGET: 'bot-chat' }), /ORCA_BRIDGE_BOT is required/);
  const botChat = loadConfig({ HOME: '/tmp/bridge-home', ORCA_BRIDGE_TARGET: 'bot-chat', ORCA_BRIDGE_BOT: 'test-bot' });
  assert.equal(botChat.target, 'bot-chat');
  assert.equal(botChat.botName, 'test-bot');
});
