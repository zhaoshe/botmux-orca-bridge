import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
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
