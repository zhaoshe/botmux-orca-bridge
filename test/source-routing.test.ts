import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  canonicalSourceKey,
  classifySource,
  formatExecutorSummary,
  formatSourceHandoffBlock,
  formatSourceRoutingBlock,
  hostSnapshotIdentity,
  parseInteractionContext,
  readHostSourceEnv,
  sameSourceIdentity,
  sourceChatTitle,
  sourceHandoffBody,
  sourceKeyHash,
  type InteractionContext,
  type SourceIdentity,
} from '../src/source-routing.js';

const app = 'cli_0123456789abcdef';
const owner = 'ou_owner_1';
const actor = 'ou_actor_1';
const chat = 'oc_0123456789abcdef';
const root = 'om_0123456789abcdef';
const session = '11111111-2222-4333-8444-555555555555';

function context(overrides: Partial<InteractionContext> = {}): InteractionContext {
  return {
    larkAppId: app, sessionId: session, status: 'active', chatId: chat, rootMessageId: null,
    scope: 'chat', chatType: 'group', ownerOpenId: owner, actorOpenId: actor, canTalk: true,
    observedAt: '2026-12-24T00:00:00.000Z', ...overrides,
  };
}

const config = { environment: 'local', botName: 'test-bot' };

test('interaction-context is parsed against the exact app, session and actor requested', () => {
  const expected = { larkAppId: app, sessionId: session };
  const parsed = parseInteractionContext({ ok: true, schemaVersion: 1, context: context() }, expected);
  assert.equal(parsed.chatId, chat);
  assert.equal(parsed.scope, 'chat');
  assert.equal(parsed.rootMessageId, null);
  const thread = parseInteractionContext({ ok: true, schemaVersion: 1,
    context: context({ scope: 'thread', rootMessageId: root }) }, expected);
  assert.equal(thread.rootMessageId, root);
  const withActor = parseInteractionContext({ ok: true, schemaVersion: 1, context: context() },
    { ...expected, actorOpenId: actor });
  assert.equal(withActor.actorOpenId, actor);
  for (const [raw, pattern] of [
    [{ ok: false, error: 'interaction_origin_unavailable' }, /interaction_origin_unavailable/],
    [{ ok: true, schemaVersion: 2, context: context() }, /schema version/],
    [{ ok: true, schemaVersion: 1, context: context({ larkAppId: 'cli_other' }) }, /different Feishu application/],
    [{ ok: true, schemaVersion: 1, context: context({ sessionId: 'other' }) }, /different botmux session/],
    [{ ok: true, schemaVersion: 1, context: context({ status: 'closed' }) }, /not active/],
    [{ ok: true, schemaVersion: 1, context: context({ chatId: 'not_a_chat' }) }, /authoritative chat identity/],
    [{ ok: true, schemaVersion: 1, context: { ...context(), scope: 'ambient' } }, /unsupported session scope/],
    [{ ok: true, schemaVersion: 1, context: { ...context(), chatType: 'topic' } }, /unsupported chat type/],
    [{ ok: true, schemaVersion: 1, context: context({ actorOpenId: 'bad' }) }, /actor identity/],
    [{ ok: true, schemaVersion: 1, context: context({ scope: 'thread', rootMessageId: null }) }, /stable topic root/],
    [{ ok: true, schemaVersion: 1, context: context({ rootMessageId: root }) }, /chat scope carries a topic root/],
    [{ ok: true, schemaVersion: 1, context: context({ ownerOpenId: 'bad' }) }, /owner identity/],
  ] as const) {
    assert.throws(() => parseInteractionContext(raw, expected), pattern);
  }
  assert.throws(() => parseInteractionContext({ ok: true, schemaVersion: 1, context: context() },
    { ...expected, actorOpenId: 'ou_someone_else' }), /different actor/);
});

test('classification freezes group, topic and private routes with topic precedence for groups', () => {
  const group = classifySource(context(), config);
  assert.deepEqual(group, { environment: 'local', botName: 'test-bot', larkAppId: app,
    chatId: chat, kind: 'group' });
  const topic = classifySource(context({ scope: 'thread', rootMessageId: root }), config);
  assert.deepEqual(topic, { environment: 'local', botName: 'test-bot', larkAppId: app,
    chatId: chat, kind: 'topic', rootMessageId: root });
  const direct = classifySource(context({ chatType: 'p2p' }), config);
  assert.deepEqual(direct, { environment: 'local', botName: 'test-bot', larkAppId: app,
    chatId: chat, kind: 'private', userId: owner });
  // A p2p thread stays on the private route: one conversation per user and Bot.
  const directThread = classifySource(context({ chatType: 'p2p', scope: 'thread', rootMessageId: root }), config);
  assert.equal(directThread.kind, 'private');
  assert.equal(directThread.userId, owner);
  assert.equal(directThread.rootMessageId, undefined);
  assert.throws(() => classifySource(context({ canTalk: false }), config), /talk permission/);
  assert.throws(() => classifySource(context({ chatType: 'p2p', ownerOpenId: null }), config), /user identity/);
});

test('source keys separate environment, Bot, application, chat, topic root and private user', () => {
  const base = classifySource(context(), config);
  const key = canonicalSourceKey(base);
  assert.deepEqual(JSON.parse(key).slice(0, 4), ['botmux-orca-bridge.source.v1', 'local', 'test-bot', app]);
  assert.equal(sourceKeyHash(base), sourceKeyHash({ ...base }));
  assert.equal(sameSourceIdentity(base, { ...base }), true);
  const variants: SourceIdentity[] = [
    { ...base, environment: 'other' },
    { ...base, botName: 'other-bot' },
    { ...base, larkAppId: 'cli_other' },
    { ...base, chatId: 'oc_other' },
    { ...base, kind: 'topic', rootMessageId: root },
    { ...base, kind: 'private', userId: owner },
    { ...base, kind: 'private', userId: 'ou_other' },
  ];
  const hashes = new Set([sourceKeyHash(base), ...variants.map((variant) => sourceKeyHash(variant))]);
  assert.equal(hashes.size, variants.length + 1);
  const title = sourceChatTitle(base);
  assert.match(title, /^BotMuxBridge source group [a-f0-9]{12}$/);
  assert.ok(!title.includes(chat) && !title.includes(owner) && !title.includes(app));
});

test('host source env builds the same route only when every identity field is present', () => {
  const env = {
    BOTMUX_SESSION_ID: session, BOTMUX_LARK_APP_ID: app, BOTMUX_CHAT_ID: chat,
    BOTMUX_CHAT_TYPE: 'group', BOTMUX_SESSION_SCOPE: 'chat', BOTMUX_OWNER_OPEN_ID: owner,
  };
  const snapshot = readHostSourceEnv(env);
  assert.deepEqual(hostSnapshotIdentity(snapshot, session, config), {
    identity: classifySource(context(), config),
  });
  const threadEnv = { ...env, BOTMUX_SESSION_SCOPE: 'thread', BOTMUX_ROOT_MESSAGE_ID: root };
  assert.deepEqual(hostSnapshotIdentity(readHostSourceEnv(threadEnv), session, config), {
    identity: classifySource(context({ scope: 'thread', rootMessageId: root }), config),
  });
  const directEnv = { ...env, BOTMUX_CHAT_TYPE: 'p2p', BOTMUX_OWNER_OPEN_ID: owner };
  assert.deepEqual(hostSnapshotIdentity(readHostSourceEnv(directEnv), session, config), {
    identity: classifySource(context({ chatType: 'p2p' }), config),
  });
  assert.equal(readHostSourceEnv({}), undefined);
  assert.deepEqual(hostSnapshotIdentity(readHostSourceEnv({ ...env, BOTMUX_CHAT_TYPE: undefined }),
    session, config), { missing: 'BOTMUX_CHAT_TYPE' });
  const threadSnapshot = hostSnapshotIdentity(readHostSourceEnv(threadEnv), session, config);
  assert.ok('identity' in threadSnapshot);
  assert.deepEqual(threadSnapshot.identity, classifySource(context({ scope: 'thread', rootMessageId: root }), config));
  assert.deepEqual(hostSnapshotIdentity(readHostSourceEnv({ ...threadEnv, BOTMUX_ROOT_MESSAGE_ID: '' }),
    session, config), { missing: 'BOTMUX_ROOT_MESSAGE_ID' });
  assert.deepEqual(hostSnapshotIdentity(readHostSourceEnv({ ...directEnv, BOTMUX_OWNER_OPEN_ID: '' }),
    session, config), { missing: 'BOTMUX_OWNER_OPEN_ID' });
  assert.deepEqual(hostSnapshotIdentity(readHostSourceEnv({ ...env, BOTMUX_SESSION_ID: 'other' }),
    session, config), { missing: 'host source env belongs to a different botmux session' });
});

test('source routing and handoff blocks preserve original request identity and rules ordering', () => {
  const identity = classifySource(context({ scope: 'thread', rootMessageId: root }), config);
  const hash = sourceKeyHash(identity);
  const routing = formatSourceRoutingBlock(identity.kind, hash);
  assert.match(routing, /<botmux_source_routing/);
  assert.match(routing, /owning chat/);
  assert.match(routing, /private-chat content/);
  assert.match(routing, /send ONLY the structured Item bind/);
  assert.match(routing, /Do NOT send a native chat-to-chat handoff/);
  assert.match(routing, /takes precedence over the generic public-mail delegation rule/);
  assert.match(routing, /do NOT send your own final reply to the original question/);
  assert.match(routing, /refuses a duplicate dispatch/);
  assert.ok(!routing.includes(chat) && !routing.includes(root));
  const envelope = {
    runId: 'run_one', questionId: 'msg_question', turnId: 'turn-one', generation: 2,
    requestTag: 'nonce-one', itemUid: '33333333-3333-4333-8333-333333333333',
    botId: '44444444-4444-4444-8444-444444444444', sourceKind: 'topic' as const, sourceKey: hash,
  };
  const executors = [{ kind: 'dispatch', ref: 'ctx_worker', state: 'working', title: 'Implement' }];
  assert.equal(formatExecutorSummary(executors), 'dispatch:ctx_worker state=working (Implement)');
  assert.equal(formatExecutorSummary([]), 'none recorded on the Item');
  // A missing links field is unknown ownership evidence, never "none recorded".
  assert.match(formatExecutorSummary(undefined), /not reported by Orca \(unknown/);
  // Link titles/states come from native records but are still rendered as public
  // one-line text inside the trusted handoff block.
  assert.equal(formatExecutorSummary([
    { kind: 'dispatch\nrun', ref: 'ctx_\u2028worker', state: 'working\x00', title: 'Implement\r\nnow\u2029' },
  ]), 'dispatch run:ctx_ worker state=working (Implement now)');
  const block = formatSourceHandoffBlock(envelope, '事项 7 · Deliverable', executors);
  assert.match(block, /<botmux_source_handoff/);
  assert.match(block, /事项 7 · Deliverable/);
  assert.match(block, /ctx_worker state=working/);
  assert.match(formatSourceHandoffBlock(envelope, '事项 7 · Deliverable', undefined), /not reported by Orca/);
  assert.match(block, /BOTMUX_ITEM_MILESTONE_V1/);
  assert.match(block, /"questionId":"msg_question"/);
  assert.match(block, /exact same source request identity/);
  assert.match(block, /do not execute the pass again/);
  assert.match(block, /not proof that the task is complete/);
  const body = sourceHandoffBody({
    envelope, itemLabel: '事项 7 · Deliverable', executors, rules: 'RELEASE RULES',
    untrustedSourceText: 'untrusted source request',
  });
  assert.ok(body.indexOf('RELEASE RULES') < body.indexOf('untrusted source request'));
  assert.ok(body.indexOf('<botmux_source_handoff') < body.indexOf('untrusted source request'));
  assert.match(body, /real agent mail, not an owner-attested message/);
});

test('source-scoped config is explicit, bounded and keeps the other modes compatible', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.botChatMode, 'per-session');
  assert.equal(defaults.coordinator, undefined);
  assert.equal(defaults.sourceScoped, undefined);
  const base = {
    ORCA_BRIDGE_TARGET: 'bot-chat', ORCA_BRIDGE_BOT: 'test-bot',
    ORCA_BRIDGE_BOT_CHAT_MODE: 'source-scoped',
    ORCA_BRIDGE_SOURCE_ROOT: '/tmp/approved-root',
    ORCA_BRIDGE_STATE_DIR: '/tmp/source-state',
  };
  const config = loadConfig(base);
  assert.equal(config.sourceScoped?.root, '/tmp/approved-root');
  assert.equal(config.sourceScoped?.botmuxBin, 'botmux');
  assert.equal(config.sourceScoped?.lockWaitS, 60);
  assert.match(config.sourceScoped?.rulesHash ?? '', /^[a-f0-9]{64}$/);
  assert.equal(config.coordinator, undefined);
  const tuned = loadConfig({ ...base, ORCA_BRIDGE_BOTMUX_BIN: '/opt/botmux', ORCA_BRIDGE_SOURCE_LOCK_WAIT_S: '15',
    BOTMUX_SESSION_ID: session, BOTMUX_LARK_APP_ID: app, BOTMUX_CHAT_ID: chat, BOTMUX_CHAT_TYPE: 'group',
    BOTMUX_SESSION_SCOPE: 'chat' });
  assert.equal(tuned.sourceScoped?.botmuxBin, '/opt/botmux');
  assert.equal(tuned.sourceScoped?.lockWaitS, 15);
  assert.equal(tuned.hostSource?.sessionId, session);
  for (const bad of [
    { ...base, ORCA_BRIDGE_TARGET: 'agent' },
    { ...base, ORCA_BRIDGE_BOT_CHAT_MODE: 'source' },
    { ...base, ORCA_BRIDGE_SOURCE_ROOT: 'relative' },
    { ...base, ORCA_BRIDGE_SOURCE_ROOT: '' },
    { ...base, ORCA_BRIDGE_SOURCE_LOCK_WAIT_S: '0' },
    { ...base, ORCA_BRIDGE_SOURCE_LOCK_WAIT_S: '86401' },
    { ...base, HOME: '/tmp/home', ORCA_BRIDGE_STATE_DIR: '/tmp/home/.local/state/botmux-orca-bridge' },
  ]) assert.throws(() => loadConfig(bad));
  // Existing coordinator mode still parses exactly as before.
  const coordinator = loadConfig({
    ORCA_BRIDGE_TARGET: 'bot-chat', ORCA_BRIDGE_BOT: 'test-bot', ORCA_BRIDGE_BOT_CHAT_MODE: 'coordinator',
    ORCA_BRIDGE_COORDINATOR_CHAT_TITLE: 'BotMuxBridge', ORCA_BRIDGE_COORDINATOR_ROOT: '/tmp/root',
    ORCA_BRIDGE_STATE_DIR: '/tmp/coord-state',
  });
  assert.equal(coordinator.coordinator?.title, 'BotMuxBridge');
  assert.equal(coordinator.sourceScoped, undefined);
});
