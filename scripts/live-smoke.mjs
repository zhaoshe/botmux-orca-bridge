#!/usr/bin/env node
// Opt-in smoke test against a real Orca runtime on a throwaway repository.
// It creates one worktree and one agent session, sends one prompt, reads the
// reply, optionally exercises cancel, then removes the worktree it created.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../dist/config.js';
import { Logger } from '../dist/log.js';
import { OrcaAdapter } from '../dist/orca/adapter.js';
import { OrcaCli } from '../dist/orca/cli.js';

const orcaBin = process.env.ORCA_BIN ?? 'orca';
const surface = process.env.ORCA_BRIDGE_SURFACE === 'terminal' ? 'terminal' : 'chat';
const logger = new Logger('info');
const cli = new OrcaCli({ bin: orcaBin, timeoutMs: 180_000, logger });
const adapter = new OrcaAdapter(cli, { agent: process.env.ORCA_BRIDGE_AGENT ?? 'codex', surface, worktreeMode: 'per-session', waitTimeoutS: 120, pollMs: 1000 });

const root = mkdtempSync(join(tmpdir(), 'botmux-orca-smoke-'));
const repoDir = join(root, 'repo');
mkdirSync(repoDir);
execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
writeFileSync(join(repoDir, 'README.md'), '# smoke\n');
execFileSync('git', ['-C', repoDir, 'add', 'README.md']);
execFileSync('git', ['-C', repoDir, '-c', 'user.name=smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-q', '-m', 'init']);

let worktreeId;
try {
  const repo = await adapter.addRepo(repoDir, 'git');
  logger.info('repo registered', { repoId: repo.id });
  const launched = await adapter.createWorktree({ repoId: repo.id, name: `smoke-${Date.now()}` });
  worktreeId = launched.worktreeId;
  logger.info('worktree created', { worktreeId, path: launched.worktreePath, surface: launched.outcomeKind });
  if (launched.outcomeKind === 'chat') {
    const receipt = await adapter.agentSend(`orca_session_id:${launched.handle}`, 'Reply with the single word: pong');
    const wait = await adapter.agentWait(receipt.requestId, 120);
    logger.info('turn outcome', { outcome: wait.outcome });
    if (wait.outcome === 'done') {
      const read = await adapter.agentRead(`orca_session_id:${launched.handle}`, 5);
      logger.info('reply', { text: read.entries.at(-1)?.text?.slice(0, 200) });
    }
  } else {
    await adapter.terminalSend(launched.handle, 'Reply with the single word: pong', { waitSubmitS: 10 });
    const idle = await adapter.terminalWaitIdle(launched.handle, 120_000);
    logger.info('terminal idle', { satisfied: idle.satisfied });
    const agents = await adapter.listAgents(launched.worktreeId);
    const agent = agents.find((row) => row.terminalHandle === launched.handle);
    if (agent?.orcaSessionId) {
      const read = await adapter.agentRead(agent.orcaSessionId, 5);
      logger.info('reply', { text: read.entries.at(-1)?.text?.slice(0, 200) });
    }
    const closed = await adapter.terminalClose(launched.handle);
    logger.info('terminal closed', { status: closed.status });
  }
} finally {
  if (worktreeId) {
    const removed = spawnSync(orcaBin, ['worktree', 'rm', '--worktree', `id:${worktreeId}`, '--json'], { encoding: 'utf8' });
    logger.info('worktree cleanup', { exitCode: removed.status, output: removed.stdout.slice(0, 300) });
  }
  rmSync(root, { recursive: true, force: true });
}
