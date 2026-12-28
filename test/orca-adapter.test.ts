import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Logger } from '../src/log.js';
import { OrcaAdapter } from '../src/orca/adapter.js';
import { OrcaCli } from '../src/orca/cli.js';

const fakeOrca = fileURLToPath(new URL('../../test/fixtures/fake-orca/orca.mjs', import.meta.url));

function harness(env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-adapter-'));
  const worldPath = join(dir, 'world.json');
  const cli = new OrcaCli({ bin: fakeOrca, timeoutMs: 20_000, logger: new Logger('error'), env: { ...process.env, FAKE_ORCA_WORLD: worldPath, ...env } });
  const adapter = new OrcaAdapter(cli, { agent: 'codex', surface: 'chat', worktreeMode: 'per-session', waitTimeoutS: 5, pollMs: 50 });
  const world = () => JSON.parse(readFileSync(worldPath, 'utf8'));
  return { adapter, world, worldPath };
}

test('resolves repos by longest path prefix and adds missing ones', async () => {
  const { adapter, world } = harness();
  const repo = await adapter.addRepo('/tmp/bridge-prefix/repo', 'git');
  const listed = await adapter.listRepos();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, repo.id);
  assert.equal(world().repos.length, 1);
});

test('a lost worktree-create reply is replayed, never duplicated', async () => {
  const { adapter, world } = harness({ FAKE_ORCA_LOST_REPLY: 'worktree-create' });
  const repo = await adapter.addRepo('/tmp/bridge-replay/repo', 'git');
  await assert.rejects(adapter.createWorktree({ repoId: repo.id, name: 'task-1' }), /--retry-launch (op-[a-f0-9-]+)/);
  assert.equal(world().worktrees.filter((row: { isMainWorktree?: boolean }) => !row.isMainWorktree).length, 1, 'side effect happened once');
  const opId = Object.keys(world().operations)[0];
  assert.ok(opId);
  const replay = await adapter.createWorktree({ repoId: repo.id, name: 'task-1', retryLaunch: opId });
  assert.equal(replay.outcomeKind, 'chat');
  assert.equal(world().worktrees.filter((row: { isMainWorktree?: boolean }) => !row.isMainWorktree).length, 1, 'replay did not create a second worktree');
  assert.equal(world().agents.length, 1);
});

test('a lost agent-send reply is replayed with --retry-request and sends once', async () => {
  const { adapter, world } = harness({ FAKE_ORCA_LOST_REPLY: 'agent-send' });
  const repo = await adapter.addRepo('/tmp/bridge-send/repo', 'git');
  const launched = await adapter.createWorktree({ repoId: repo.id, name: 'send-1' });
  assert.equal(launched.outcomeKind, 'chat');
  const sessionId = `orca_session_id:${launched.handle}`;
  await assert.rejects(adapter.agentSend(sessionId, 'hello'), /--retry-request (req-[a-f0-9-]+)/);
  const requestId = Object.keys(world().receipts)[0];
  assert.ok(requestId);
  const receipt = await adapter.agentSend(sessionId, 'hello', requestId);
  assert.equal(receipt.requestId, requestId);
  const agent = world().agents[0];
  assert.equal(agent.entries.filter((entry: { role: string }) => entry.role === 'user').length, 1, 'prompt was accepted once');
  const wait = await adapter.agentWait(requestId, 5);
  assert.equal(wait.outcome, 'done');
  const read = await adapter.agentRead(sessionId, 5);
  assert.equal(read.entries.at(-1)?.text, 'Echo: hello');
});

test('agent wait surfaces non-done outcomes without guessing', async () => {
  const { adapter } = harness({ FAKE_ORCA_WAIT_OUTCOME: 'shared' });
  const repo = await adapter.addRepo('/tmp/bridge-shared/repo', 'git');
  const launched = await adapter.createWorktree({ repoId: repo.id, name: 'shared-1' });
  const receipt = await adapter.agentSend(`orca_session_id:${launched.handle}`, 'x');
  const wait = await adapter.agentWait(receipt.requestId, 5);
  assert.equal(wait.outcome, 'shared');
});

test('an unknown launch outcome is replayed with --retry-launch', async () => {
  const { adapter, world } = harness({ FAKE_ORCA_LAUNCH_UNKNOWN: '1' });
  const repo = await adapter.addRepo('/tmp/bridge-unknown/repo', 'git');
  await assert.rejects(adapter.createWorktree({ repoId: repo.id, name: 'unknown-1' }), /--retry-launch (op-[a-f0-9-]+)/);
  assert.equal(world().worktrees.filter((row: { isMainWorktree?: boolean }) => !row.isMainWorktree).length, 1, 'side effect happened once');
  const opId = Object.keys(world().operations)[0];
  assert.ok(opId);
  const replay = await adapter.createWorktree({ repoId: repo.id, name: 'unknown-1', retryLaunch: opId });
  assert.equal(replay.outcomeKind, 'chat');
  assert.equal(world().worktrees.filter((row: { isMainWorktree?: boolean }) => !row.isMainWorktree).length, 1, 'replay did not create a second worktree');
});

test('terminal path: send, wait idle, read transcript, close and verify', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-terminal-'));
  const worldPath = join(dir, 'world.json');
  const cli = new OrcaCli({ bin: fakeOrca, timeoutMs: 20_000, logger: new Logger('error'), env: { ...process.env, FAKE_ORCA_WORLD: worldPath } });
  const adapter = new OrcaAdapter(cli, { agent: 'codex', surface: 'terminal', worktreeMode: 'per-session', waitTimeoutS: 5, pollMs: 50 });
  const repo = await adapter.addRepo('/tmp/bridge-term/repo', 'git');
  const launched = await adapter.createWorktree({ repoId: repo.id, name: 'term-1' });
  assert.equal(launched.outcomeKind, 'terminal');
  assert.ok(launched.handle.startsWith('term_'));
  await adapter.terminalSend(launched.handle, 'run tests', { waitSubmitS: 2 });
  const idle = await adapter.terminalWaitIdle(launched.handle, 2000);
  assert.equal(idle.satisfied, true);
  const agents = await adapter.listAgents(launched.worktreeId);
  const terminalAgent = agents.find((agent) => agent.terminalHandle === launched.handle);
  assert.ok(terminalAgent?.orcaSessionId);
  const terminals = await adapter.listAgents(launched.worktreeId).then(() => adapter.listTerminals(launched.worktreeId));
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0]?.handle, launched.handle);
  assert.equal(terminals[0]?.connected, true);
  const read = await adapter.agentRead(terminalAgent.orcaSessionId, 5);
  assert.equal(read.entries.at(-1)?.text, 'Echo: run tests');
  const closed = await adapter.terminalClose(launched.handle);
  assert.equal(closed.ptyKilled, true);
  const shown = await adapter.terminalShow(launched.handle);
  assert.equal(shown.connected, false);
  assert.equal(shown.writable, false);
});

test('bot-chat adapter creates a Run, sends to a new chat, and reads the Run inbox', async () => {
  const { adapter, world } = harness();
  const run = await adapter.runCreate('botmux bridge test');
  assert.match(run.runId, /^run_/);
  const sent = await adapter.orchestrationSend({
    bot: 'test-bot',
    chat: 'new',
    subject: 'botmux: test',
    body: 'hello',
    run: run.runId,
  });
  assert.match(sent.messageId, /^msg_/);
  const chats = await adapter.botChats('test-bot', false);
  assert.equal(chats.length, 1);
  assert.equal(chats[0]?.title, "your owner's agent: botmux: test");
  const inbox = await adapter.orchestrationInbox(run.runId);
  assert.equal(inbox.length, 2);
  const check = await adapter.orchestrationCheck(run.runId, false, 0);
  assert.equal(check.messages.length, 1);
  const reply = check.messages[0];
  assert.equal(reply?.type, 'status');
  assert.equal(reply?.from, `orca_session_id:${chats[0]?.id}`);
  assert.equal(reply?.body, 'pong');
  assert.equal(reply?.payload?.requestId, sent.messageId);
  const empty = await adapter.orchestrationCheck(run.runId, false, 0);
  assert.equal(empty.messages.length, 0);
  assert.equal(world().orchestrationMessages.length, 2);
});

test('orchestration inbox parses full payload strings and thread ids', async () => {
  const { adapter } = harness({ FAKE_ORCA_INBOX_FULL: '1' });
  const run = await adapter.runCreate('botmux bridge full inbox');
  const sent = await adapter.orchestrationSend({
    bot: 'test-bot',
    chat: 'new',
    subject: 'botmux: full',
    body: 'hello',
    run: run.runId,
  });
  const inbox = await adapter.orchestrationInbox(run.runId);
  const reply = inbox.find((message) => message.id !== sent.messageId);
  assert.ok(reply);
  assert.equal(reply?.payload?.requestId, sent.messageId);
  assert.equal(reply?.threadId, sent.messageId);
  assert.equal(reply?.to, `run:${run.runId}`);
  assert.equal(reply?.handled, false);
});

test('orchestration inbox --full requests the whole record and parses sequence and created_at', async () => {
  const { adapter, world } = harness();
  const run = await adapter.runCreate('botmux bridge transcript inbox');
  const sent = await adapter.orchestrationSend({
    bot: 'test-bot',
    chat: 'new',
    subject: 'botmux: transcript',
    body: 'hello',
    run: run.runId,
  });
  const inbox = await adapter.orchestrationInbox(run.runId, { full: true, limit: 50 });
  assert.equal(inbox.length, 2);
  const call = world().calls.find((entry: { args: string[] }) => entry.args[0] === 'orchestration' && entry.args[1] === 'inbox');
  assert.ok(call?.args.includes('--full'));
  assert.equal(call?.args[call.args.indexOf('--limit') + 1], '50');
  const question = inbox.find((message) => message.type === 'question');
  const reply = inbox.find((message) => message.id !== sent.messageId);
  assert.equal(typeof question?.sequence, 'number');
  assert.equal(typeof question?.createdAt, 'string');
  assert.equal(typeof reply?.sequence, 'number');
  assert.ok(reply?.to === `run:${run.runId}`);
  assert.ok((reply?.sequence ?? 0) > (question?.sequence ?? 0));
  assert.equal(reply?.payload?.requestId, sent.messageId);
});

test('agent read parses tool name/state and message entries from an Orca chat', async () => {
  const entries = [
    { kind: 'message', role: 'user', text: 'run the checks' },
    { kind: 'tool', name: 'search', state: 'completed' },
    { kind: 'tool', name: 'shell' },
    { kind: 'message', role: 'assistant', text: 'all green', tools: [{ name: 'nested', state: 'running' }] },
    { kind: 'error', text: 'boom' },
    { kind: 'approval', text: 'allow?', pending: true },
  ];
  const { adapter, world } = harness({ FAKE_ORCA_CHAT_ENTRIES: JSON.stringify(entries) });
  const run = await adapter.runCreate('botmux bridge agent read');
  await adapter.orchestrationSend({ bot: 'test-bot', chat: 'new', subject: 'botmux: read', body: 'hello', run: run.runId });
  const chat = (await adapter.botChats('test-bot', false))[0];
  assert.ok(chat);
  const read = await adapter.agentRead(chat.id, 100);
  assert.equal(read.entries.length, 6);
  assert.deepEqual(read.entries[1], { kind: 'tool', name: 'search', state: 'completed' });
  assert.deepEqual(read.entries[2], { kind: 'tool', name: 'shell' });
  assert.equal(read.entries[3]?.role, 'assistant');
  assert.equal(read.entries[3]?.tools?.[0]?.name, 'nested');
  assert.equal(read.entries[3]?.tools?.[0]?.state, 'running');
  assert.equal(read.entries[4]?.kind, 'error');
  assert.equal(read.entries[5]?.pending, true);
  const call = world().calls.find((entry: { args: string[] }) => entry.args[0] === 'agent' && entry.args[1] === 'read');
  assert.deepEqual(call?.args, ['agent', 'read', chat.id, '--limit', '100']);
});

test('orchestration check wait returns timedOut and then receives a delayed reply', async () => {
  const { adapter } = harness({ FAKE_ORCA_BOT_REPLY_DELAY_MS: '400' });
  const run = await adapter.runCreate('botmux bridge wait');
  const sent = await adapter.orchestrationSend({
    bot: 'test-bot',
    chat: 'new',
    subject: 'botmux: wait',
    body: 'hello',
    run: run.runId,
  });
  const timedOut = await adapter.orchestrationCheck(run.runId, true, 50);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.messages.length, 0);
  const got = await adapter.orchestrationCheck(run.runId, true, 2000);
  assert.equal(got.timedOut, false);
  assert.equal(got.messages[0]?.payload?.requestId, sent.messageId);
});

test('orchestration send replay with --retry-request does not create a second chat', async () => {
  const { adapter, world } = harness({ FAKE_ORCA_LOST_REPLY: 'orchestration-send-new', FAKE_ORCA_LOST_REPLY_ONCE: '1' });
  const run = await adapter.runCreate('botmux bridge replay');
  let retryId = '';
  await assert.rejects(
    adapter.orchestrationSend({
      bot: 'test-bot',
      chat: 'new',
      subject: 'botmux: replay',
      body: 'hello',
      run: run.runId,
    }),
    (error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      retryId = /--retry-request ([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/.exec(text)?.[1] ?? '';
      return retryId.length > 0;
    },
  );
  assert.equal(world().botChats.length, 1);
  const replay = await adapter.orchestrationSend({
    bot: 'test-bot',
    chat: 'new',
    subject: 'botmux: replay',
    body: 'hello',
    run: run.runId,
    retryRequest: retryId,
  });
  assert.match(replay.messageId, /^msg_/);
  assert.equal(world().botChats.length, 1);
  assert.equal(world().orchestrationMessages.filter((message: { type: string }) => message.type === 'question').length, 1);
});

test('orchestration task-list uses the full shape and rejects malformed or incomplete data', async () => {
  const { adapter, world, worldPath } = harness();
  const run = await adapter.runCreate('task list contract');
  const empty = await adapter.orchestrationTaskList(run.runId);
  assert.equal(empty.runId, run.runId);
  assert.equal(empty.legacyReadOnly, false);
  assert.deepEqual(empty.tasks, []);
  assert.equal(empty.count, 0);
  const call = world().calls.find((entry: { args: string[] }) =>
    entry.args[0] === 'orchestration' && entry.args[1] === 'task-list');
  assert.ok(call?.args.includes('--full'));

  const seeded = world();
  seeded.tasks = [{ id: 'task_one', run_id: run.runId, status: 'completed', title: 'historical' }];
  writeFileSync(worldPath, JSON.stringify(seeded));
  const nonempty = await adapter.orchestrationTaskList(run.runId);
  assert.equal(nonempty.count, 1);
  assert.equal(nonempty.tasks.length, 1);

  const malformed = harness({ FAKE_ORCA_TASK_LIST_MALFORMED: '1' });
  const malformedRun = await malformed.adapter.runCreate('task list malformed');
  await assert.rejects(malformed.adapter.orchestrationTaskList(malformedRun.runId), /invalid, incomplete or unsupported/);

  const incomplete = harness({ FAKE_ORCA_TASK_LIST_INCOMPLETE: '1' });
  const incompleteRun = await incomplete.adapter.runCreate('task list incomplete');
  await assert.rejects(incomplete.adapter.orchestrationTaskList(incompleteRun.runId), /invalid, incomplete or unsupported/);
});

test('bot chats lists closed chats with --all and reopens one', async () => {
  const { adapter, worldPath } = harness();
  const run = await adapter.runCreate('botmux bridge chats');
  await adapter.orchestrationSend({
    bot: 'test-bot',
    chat: 'new',
    subject: 'botmux: chats',
    body: 'hello',
    run: run.runId,
  });
  const open = await adapter.botChats('test-bot', false);
  const chatId = open[0]?.id;
  assert.ok(chatId);
  const saved = JSON.parse(readFileSync(worldPath, 'utf8'));
  saved.botChats[0].closed = true;
  saved.botChats[0].reason = 'ended';
  writeFileSync(worldPath, JSON.stringify(saved, null, 2));
  assert.equal((await adapter.botChats('test-bot', false)).length, 0);
  const all = await adapter.botChats('test-bot', true);
  assert.equal(all[0]?.closed, true);
  const opened = await adapter.botChatOpen('test-bot', chatId);
  assert.equal(opened.chatId, chatId);
  assert.equal((await adapter.botChats('test-bot', false)).length, 1);
});

test('run-create lost reply replays with --retry-request and does not create a second Run', async () => {
  const { adapter, world } = harness({ FAKE_ORCA_LOST_REPLY: 'run-create', FAKE_ORCA_LOST_REPLY_ONCE: '1' });
  let retryId = '';
  await assert.rejects(
    adapter.runCreate('botmux bridge run replay'),
    (error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      retryId = /--retry-request ([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/.exec(text)?.[1] ?? '';
      return retryId.length > 0;
    },
  );
  assert.equal(world().runs.length, 1);
  const replay = await adapter.runCreate('botmux bridge run replay', retryId);
  assert.match(replay.runId, /^run_/);
  assert.equal(world().runs.length, 1);
});

test('strict proof readers reject truncated inboxes, malformed places and malformed transcript entries', async () => {
  const chatId = '11111111-1111-4111-8111-111111111111';
  const validMail = {
    id: 'msg_one', run_id: 'run_one', from_handle: 'orca_session_id:11111111-1111-4111-8111-111111111111',
    to_handle: 'run:run_one', subject: 'botmux: turn one', body: 'body', type: 'status', thread_id: null,
    payload: null, read: 0, created_at: '2026-12-25T08:06:09Z', sequence: 0,
  };
  const adapterFor = (result: unknown) => new OrcaAdapter({
    run: async () => ({ exitCode: 0, ok: true, result, errorText: '', stderr: '', transportFailure: false }),
  } as unknown as OrcaCli, {
    agent: 'codex', surface: 'chat', worktreeMode: 'per-session', waitTimeoutS: 1, pollMs: 1,
  });

  await assert.rejects(adapterFor({ messages: [validMail], count: 2, nextCursor: 'next-page', hasMore: true })
    .orchestrationInbox('run_one', { full: true, strict: true }), /incomplete or truncated/);
  await assert.rejects(adapterFor({ messages: [validMail], count: 1 })
    .orchestrationInbox('run_one', { full: true, limit: 1, strict: true }), /incomplete or truncated/);
  await assert.rejects(adapterFor({ messages: [validMail, null], count: 2 })
    .orchestrationInbox('run_one', { full: true, strict: true }), /malformed message record/);
  await assert.rejects(adapterFor({ places: [
    { orcaSessionId: chatId, kind: 'chat', state: 'done' },
    { orcaSessionId: chatId, kind: 'chat' },
  ] }).agentShow(chatId, { strict: true }), /malformed place record/);
  await assert.rejects(adapterFor({ state: 'done', limited: false, entries: [
    { kind: 'message', role: 'user', text: 'question' },
    null,
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
  ] }).agentRead(chatId, 10, { strict: true }), /malformed transcript entry/);
  await assert.rejects(adapterFor({ state: 'done', limited: false, entries: [
    { kind: 'message', role: 'user', text: 'question' },
    { kind: 'message', role: 'assistant', text: 'NO_REPLY', tools: [null] },
  ] }).agentRead(chatId, 10, { strict: true }), /malformed nested tool/);
});
