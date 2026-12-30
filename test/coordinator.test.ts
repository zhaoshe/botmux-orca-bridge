import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { coordinatorReply, coordinatorTurnBody, renderCoordinatorScreen } from '../src/coordinator.js';
import { COORDINATOR_PROGRESS_SCHEMA, coordinatorProgress } from '../src/coordinator-progress.js';
import { BUNDLED_COORDINATION_RULES, COORDINATION_RULES_MAX_BYTES, loadCoordinationRules } from '../src/coordination-rules.js';
import { formatSourceRoutingBlock } from '../src/source-routing.js';
import type { OrchestrationMail } from '../src/orca/adapter.js';
import type { SessionState } from '../src/state/store.js';

const state: SessionState = {
  version: 1, botmuxSessionId: 'topic-one', cwd: '/tmp/test', target: 'bot-chat',
  botName: 'test-bot', chatId: 'shared', runId: 'run_one',
  coordinatorRequests: [{ turnId: 'turn-one', messageId: 'msg_one', contentHash: 'hash', displayText: 'USER_ONE' }],
  worktreeMode: 'existing', agent: 'codex', surface: 'chat', generation: 1, launchAttempts: 0,
  status: 'ready', updatedAt: '',
};
const reply: OrchestrationMail = {
  id: 'reply', type: 'status', from: 'orca_session_id:shared', to: 'run:run_one',
  subject: 'Re: botmux: turn turn-one', body: 'FORMAL_ONE', threadId: 'msg_one',
  payload: { requestId: 'msg_one', botAnswer: { from: 'test-bot' } }, raw: { run_id: 'run_one' },
};

const deliveryEnv = {
  ORCA_BRIDGE_TARGET: 'bot-chat', ORCA_BRIDGE_BOT: 'test-bot',
  ORCA_BRIDGE_BOT_CHAT_MODE: 'coordinator',
  ORCA_BRIDGE_COORDINATOR_CHAT: '11111111-1111-4111-8111-111111111111',
  ORCA_BRIDGE_COORDINATOR_ROOT: '/tmp/owner-approved-root',
  ORCA_BRIDGE_STATE_DIR: '/tmp/new-owner-state',
};

test('delivery coordinator mode is explicit, bounded and hashes the bundled Bot rules', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.coordinator, undefined);
  assert.equal(defaults.coordinatorRules, undefined);
  const config = loadConfig(deliveryEnv);
  const rules = readFileSync(BUNDLED_COORDINATION_RULES);
  assert.equal(config.coordinator?.rulesHash, createHash('sha256').update(rules).digest('hex'));
  assert.equal(config.coordinatorRules, rules.toString('utf8'));
  assert.match(config.coordinatorRules!, /先用本机公开 CLI 查询你有权限的候选事项/);
  assert.match(config.coordinatorRules!, /能读 Item\/Session 不代表/);
  assert.match(config.coordinatorRules!, /独立 Review/);
  assert.match(config.coordinatorRules!, /不假定不同 worker 共享上下文/);
  assert.equal(loadCoordinationRules().hash, config.coordinator?.rulesHash);
});

test('delivery coordinator config refuses incomplete, combined and default-state routing', () => {
  for (const env of [
    { ...deliveryEnv, ORCA_BRIDGE_TARGET: 'agent' },
    { ...deliveryEnv, ORCA_BRIDGE_COORDINATOR_CHAT_TITLE: 'BotMuxBridge' },
    { ...deliveryEnv, ORCA_BRIDGE_COORDINATOR_CHAT: '' },
    { ...deliveryEnv, ORCA_BRIDGE_BOT_CHAT_MODE: 'home' },
    { ...deliveryEnv, ORCA_BRIDGE_COORDINATOR_CHAT: 'new' },
    { ...deliveryEnv, ORCA_BRIDGE_COORDINATOR_ROOT: 'relative' },
    { ...deliveryEnv, ORCA_BRIDGE_STATE_DIR: '' },
    { ...deliveryEnv, HOME: '/tmp/home', ORCA_BRIDGE_STATE_DIR: '/tmp/home/.local/state/botmux-orca-bridge' },
  ]) assert.throws(() => loadConfig(env));
  assert.equal(loadConfig({ ...deliveryEnv, ORCA_BRIDGE_COORDINATOR_CHAT: '',
    ORCA_BRIDGE_COORDINATOR_CHAT_TITLE: 'BotMuxBridge' }).coordinator?.title, 'BotMuxBridge');
});

test('empty, oversized or invalid rules fail closed only when delivery mode is enabled', () => {
  // Each case uses its own temporary file so parallel test files that read the
  // bundled asset are never affected.
  const dir = mkdtempSync(join(tmpdir(), 'bridge-rules-'));
  for (const [index, bytes] of [Buffer.alloc(0), Buffer.alloc(COORDINATION_RULES_MAX_BYTES + 1), Buffer.from([0xff, 0xfe])].entries()) {
    const file = join(dir, `rules-${index}.md`);
    writeFileSync(file, bytes);
    assert.throws(() => loadCoordinationRules(file));
    assert.throws(() => loadConfig(deliveryEnv, { coordinationRulesPath: file }));
    assert.equal(loadConfig({}, { coordinationRulesPath: file }).coordinator, undefined, 'defaults never need the coordinator asset');
  }
  // The bundled asset itself stays readable and valid.
  assert.ok(loadCoordinationRules().text.length > 0);
});

test('release rules precede untrusted request and source fields are structured without choosing an executor', () => {
  const config = loadConfig(deliveryEnv);
  const body = coordinatorTurnBody({ ...state, coordinator: config.coordinator! }, 'turn-one',
    config.coordinatorRules!, '[botmux IM sender (untrusted): unknown]\n<user_message>user request</user_message>');
  assert.ok(body.indexOf('Bot 协调规则') < body.indexOf('user request'));
  const sourceLine = body.split('\n').find((line) => line.startsWith('Source: '))!;
  const source = JSON.parse(sourceLine.slice('Source: '.length));
  assert.equal(source.sourceRun, state.runId);
  assert.equal(source.turnId, 'turn-one');
  assert.equal(source.rulesHash, config.coordinator?.rulesHash);
  assert.equal(source.workingDirectory, config.coordinator?.root);
  assert.equal(source.itemId, undefined);
  assert.equal(source.dispatchId, undefined);
  assert.equal(source.sessionId, undefined);
  assert.match(body, /real agent mail, not an owner-attested/);
});

test('composed prompts keep coordinator native rules and scope the bind-only path to source-scoped mode', () => {
  const config = loadConfig(deliveryEnv);
  const protocol = { runId: 'run_one', chatId: 'shared', turnId: 'turn-one', requestTag: 'nonce-one', generation: 1 };
  const coordinator = coordinatorTurnBody({ ...state, coordinator: config.coordinator! }, 'turn-one',
    config.coordinatorRules!, '<user_message>work</user_message>', protocol);
  assert.doesNotMatch(coordinator, /botmux_source_routing|botmux_source_handoff|send ONLY this bind|refuses a duplicate dispatch/);
  assert.match(coordinator, /Then record short milestones on that same actual Item/);
  assert.match(coordinator, /Still send exactly one native formal reply to the original question\./);
  const keyHash = 'a'.repeat(64);
  const scopedState: SessionState = { ...state, sourceScoped: {
    root: '/tmp/root', rulesHash: config.coordinator?.rulesHash ?? keyHash, keyHash,
    kind: 'group', title: 'Source', confirmedBy: 'interaction-context',
  } };
  const scoped = coordinatorTurnBody(scopedState, 'turn-one', config.coordinatorRules!,
    '<user_message>work</user_message>', protocol, {
      header: 'source-scoped coordinator', block: formatSourceRoutingBlock('group', keyHash),
    });
  assert.match(scoped, /<botmux_source_routing/);
  assert.match(scoped, /<botmux_coordinator_item/);
  assert.match(scoped, /send ONLY this bind/);
  assert.match(scoped, /do not write milestones on the Item yourself/);
  assert.match(scoped, /do not send your own final reply to the original question/);
  assert.doesNotMatch(scoped, /Still send exactly one native formal reply to the original question/);
  assert.doesNotMatch(scoped, /Then record short milestones on that same actual Item/);
  assert.match(scoped, /When this conversation owns the Item .*record short milestones/);
  assert.match(scoped, /When this conversation owns the Item, still send exactly one native formal reply/);
});

test('formal coordinator reply requires source Run, original request, turn, bot and chat', () => {
  assert.equal(coordinatorReply([reply], state, 'turn-one', 'msg_one'), reply);
  const bad: OrchestrationMail[] = [
    { ...reply, to: 'run:run_other' }, { ...reply, raw: { run_id: 'run_other' } },
    { ...reply, from: 'orca_session_id:other' }, { ...reply, type: 'error' },
    { ...reply, threadId: 'msg_other' }, { ...reply, subject: 'Re: botmux: turn turn-other' },
    { ...reply, payload: { requestId: 'msg_other', botAnswer: { from: 'test-bot' } } },
    { ...reply, payload: { requestId: 'msg_one' }, body: 'ended its turn without answering your question' },
    { ...reply, payload: { requestId: 'msg_one', botAnswer: { from: 'other-bot' } } },
    { ...reply, payload: { ...reply.payload, schema: COORDINATOR_PROGRESS_SCHEMA, kind: 'progress' } },
  ];
  for (const mail of bad) assert.equal(coordinatorReply([mail], state, 'turn-one', 'msg_one'), undefined);
  assert.equal(coordinatorReply([reply], state, 'turn-other', 'msg_one'), undefined);
  assert.throws(() => coordinatorReply([reply, { ...reply, body: 'CONFLICT' }], state, 'turn-one', 'msg_one'));
});

test('coordinator progress requires full routing metadata, original thread, turn, generation and nonce', () => {
  const expected = { runId: 'run_one', chatId: 'shared', turnId: 'turn-one', generation: 1, requestTag: 'nonce-one' };
  const payload = { schema: COORDINATOR_PROGRESS_SCHEMA, kind: 'progress', chatId: 'shared',
    turnId: 'turn-one', generation: 1, requestTag: 'nonce-one' };
  const progress: OrchestrationMail = {
    ...reply, id: 'progress', subject: 'botmux coordinator progress', body: 'Public milestone', payload,
  };
  assert.deepEqual(coordinatorProgress([progress], expected, 'msg_one'), ['Public milestone']);
  const wrong: OrchestrationMail[] = [
    { ...progress, payload: { ...payload, kind: 'final' } },
    { ...progress, payload: { ...payload, chatId: 'incorrect' } },
    { ...progress, payload: { ...payload, turnId: 'turn-two' } },
    { ...progress, payload: { ...payload, generation: 2 } },
    { ...progress, payload: { ...payload, requestTag: 'nonce-two' } },
    { ...progress, payload: { ...payload, requestId: 'msg_two' } },
    { ...progress, payload: { ...payload, botAnswer: { from: 'test-bot' } } },
    { ...progress, threadId: 'msg_two' },
    { ...progress, threadId: '' },
    { ...progress, from: 'orca_session_id:wrong' },
    { ...progress, to: 'run:run_two' },
    { ...progress, raw: { run_id: 'run_two' } },
    { ...progress, raw: {} },
    { ...progress, type: 'question' },
    { ...progress, body: '\x1b[31mcommand log' },
    { ...progress, body: 'x'.repeat(2049) },
    reply,
  ];
  assert.deepEqual(coordinatorProgress(wrong, expected, 'msg_one'), []);
});

test('interleaved source replies and screen never expose another topic or shared history', () => {
  const otherState: SessionState = { ...state, runId: 'run_two', botmuxSessionId: 'topic-two',
    coordinatorRequests: [{ turnId: 'turn-two', messageId: 'msg_two', contentHash: 'hash', displayText: 'USER_TWO' }] };
  const otherReply: OrchestrationMail = { ...reply, id: 'reply_two', to: 'run:run_two', raw: { run_id: 'run_two' },
    subject: 'Re: botmux: turn turn-two', threadId: 'msg_two', body: 'PRIVATE_TWO',
    payload: { requestId: 'msg_two', botAnswer: { from: 'test-bot' } } };
  const question: OrchestrationMail = { id: 'msg_one', type: 'question', from: 'run:run_one',
    to: 'run:coordinator_run', body: '<user_message>USER_ONE</user_message>',
    raw: { run_id: 'run_one' } };
  const inbox = [otherReply, { ...reply, payload: {}, body: 'PRIVATE_RAW_OUTPUT' }, question, reply];
  assert.equal(coordinatorReply(inbox, state, 'turn-one', 'msg_one')?.body, 'FORMAL_ONE');
  assert.equal(coordinatorReply(inbox, otherState, 'turn-two', 'msg_two')?.body, 'PRIVATE_TWO');
  const snapshot = renderCoordinatorScreen(state, inbox);
  assert.match(snapshot, /USER_ONE/);
  assert.match(snapshot, /FORMAL_ONE/);
  assert.doesNotMatch(snapshot, /PRIVATE_TWO|PRIVATE_RAW_OUTPUT/);
});

test('source request stays visible when Orca assigns outgoing mail to its execution Run', () => {
  const snapshot = renderCoordinatorScreen({ ...state, coordinatorRequests: [{
    turnId: 'turn-one', messageId: 'msg_one', contentHash: 'hash', displayText: 'CLEAN_SOURCE_REQUEST',
  }] }, [reply]);
  assert.match(snapshot, /CLEAN_SOURCE_REQUEST/);
  assert.match(snapshot, /FORMAL_ONE/);
});
