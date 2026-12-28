import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  capabilitiesFor,
  failureEvent,
  normalizeBackendState,
  normalizeTerminalScreenEvent,
  parseCommandLine,
  readyEvent,
  terminalScreenEvent,
} from '../src/protocol/validate.js';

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

test('cancel is advertised for terminal agents and bot-chat', () => {
  assert.ok(capabilitiesFor('terminal').includes('cancel'));
  assert.ok(!capabilitiesFor('chat').includes('cancel'));
  assert.ok(capabilitiesFor('terminal', 'bot-chat').includes('cancel'));
  for (const capability of ['start', 'resume', 'turn', 'detach', 'reattach', 'status']) {
    assert.ok(capabilitiesFor('chat').includes(capability));
    assert.ok(capabilitiesFor('terminal', 'bot-chat').includes(capability));
  }
});

test('only bot-chat advertises terminal_screen and turn display capabilities', () => {
  assert.deepEqual(capabilitiesFor('chat'), ['start', 'resume', 'turn', 'detach', 'reattach', 'status']);
  assert.deepEqual(capabilitiesFor('terminal'), ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status']);
  for (const surface of ['chat', 'terminal'] as const) {
    assert.deepEqual(capabilitiesFor(surface, 'bot-chat'), ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status', 'terminal_screen', 'turn_activity', 'turn_cot']);
    assert.ok(!capabilitiesFor(surface).includes('terminal_screen'));
    assert.ok(!capabilitiesFor(surface, 'bot-chat').includes('terminal_input'));
    assert.ok(!capabilitiesFor(surface, 'bot-chat').includes('terminal_resize'));
  }
});

test('terminal_screen events are validated against the host bounds', () => {
  const event = terminalScreenEvent({ generation: 2, sequence: 10, cols: 120, rows: 40, snapshot: 'hello' });
  assert.equal(event.type, 'terminal_screen');
  assert.equal(event.protocol, 'botmux.remote-runner');
  assert.equal(event.version, 1);
  assert.deepEqual(normalizeTerminalScreenEvent(event), event);
  assert.equal(normalizeTerminalScreenEvent({ ...event, type: 'progress' }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, generation: -1 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, sequence: 1.5 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, cols: 0 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, cols: 1001 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, rows: 0 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, rows: 1001 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, snapshot: 42 }), undefined);
  assert.equal(normalizeTerminalScreenEvent({ ...event, snapshot: 'x'.repeat(4 * 1024 * 1024 + 1) }), undefined);
  assert.throws(() => terminalScreenEvent({ generation: 1, sequence: 1, cols: 0, rows: 40, snapshot: '' }));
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

test('final_ack and ready.pendingFinals match the pinned host contract', () => {
  const parsed = parseCommandLine(JSON.stringify({
    ...base, type: 'final_ack', requestId: 'ack-1', turnId: 'turn-1',
  }));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.command.type, 'final_ack');
    if (parsed.command.type === 'final_ack') assert.equal(parsed.command.turnId, 'turn-1');
  }
  assert.equal(parseCommandLine(JSON.stringify({
    ...base, type: 'final_ack', requestId: 'ack-2', turnId: 'bad id!',
  })).ok, false);
  const ready = readyEvent('ready-1', { version: 1, provider: 'orca', generation: 1 }, undefined, [
    { turnId: 'turn-1', content: 'BOTMUX_NOTHING_TO_SEND' },
  ]);
  assert.deepEqual(ready.pendingFinals, [{ turnId: 'turn-1', content: 'BOTMUX_NOTHING_TO_SEND' }]);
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

test('config parses the bot-chat progress poll interval', () => {
  assert.equal(loadConfig({ HOME: '/tmp/bridge-home' }).progressPollMs, 3000);
  const custom = loadConfig({ HOME: '/tmp/bridge-home', ORCA_BRIDGE_PROGRESS_POLL_MS: '250' });
  assert.equal(custom.progressPollMs, 250);
  assert.equal(loadConfig({ HOME: '/tmp/bridge-home', ORCA_BRIDGE_PROGRESS_POLL_MS: '0' }).progressPollMs, 0);
  assert.throws(() => loadConfig({ HOME: '/tmp/bridge-home', ORCA_BRIDGE_PROGRESS_POLL_MS: '-1' }), /ORCA_BRIDGE_PROGRESS_POLL_MS/);
});
