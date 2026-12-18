#!/usr/bin/env node
// Opt-in smoke test against a real Orca runtime on a throwaway repository.
// It creates one worktree and one agent session, sends one prompt, reads the
// reply, optionally exercises cancel, then removes the worktree it created.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '../dist/log.js';
import { OrcaAdapter } from '../dist/orca/adapter.js';
import { OrcaCli } from '../dist/orca/cli.js';
import { BridgeError } from '../dist/errors.js';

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
let repoId;
const trustPath = join(homedir(), '.codex', 'config.toml');
const trustMarker = '# botmux-orca-bridge smoke trust (temporary)';
let trustEntry;
let trustBackup;
try {
  const repo = await adapter.addRepo(repoDir, 'git');
  repoId = repo.id;
  logger.info('repo registered', { repoId: repo.id });
  const name = `smoke-${Date.now()}`;
  let launched;
  const reuse = process.env.ORCA_SMOKE_WORKTREE;
  if (reuse) {
    // Reuse a worktree a person has already answered the prompt for.
    const terminals = await adapter.listTerminals(reuse);
    const live = terminals.find((row) => row.connected && row.writable);
    if (!live) throw new Error(`no connected terminal in ${reuse}; open its terminal in Orca first`);
    launched = { outcomeKind: 'terminal', handle: live.handle, worktreeId: live.worktreeId, worktreePath: undefined };
    logger.info('reusing worktree', { worktree: reuse, handle: live.handle });
  } else if (process.env.ORCA_SMOKE_TRUST === '1') {
    // Trust the folder before the agent CLI starts, so it never shows the prompt.
    const bare = await adapter.createBareWorktree({ repoId: repo.id, name });
    worktreeId = bare.worktreeId;
    trustBackup = `${trustPath}.botmux-smoke-backup`;
    copyFileSync(trustPath, trustBackup);
    trustEntry = bare.worktreePath;
    appendFileSync(trustPath, `\n${trustMarker}\n[projects."${trustEntry}"]\ntrust_level = "trusted"\n`);
    logger.info('temporary trust added', { path: trustEntry });
    launched = await adapter.launchAgent({ worktreeSelector: `id:${bare.worktreeId}` });
  } else {
    try {
      launched = await adapter.createWorktree({ repoId: repo.id, name });
    } catch (error) {
      const retryLaunch = error instanceof BridgeError && error.retryable ? /--retry-launch ([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/.exec(error.message)?.[1] : undefined;
      if (!retryLaunch) throw error;
      logger.warn('launch outcome unknown; replaying with --retry-launch', { retryLaunch });
      launched = await adapter.createWorktree({ repoId: repo.id, name, retryLaunch });
    }
  }
  worktreeId = reuse ? undefined : launched.worktreeId;
  logger.info('worktree created', { worktreeId, path: launched.worktreePath, surface: launched.outcomeKind });
  if (launched.outcomeKind === 'chat') {
    const sessionId = launched.handle.startsWith('orca_session_id:') ? launched.handle : `orca_session_id:${launched.handle}`;
    const receipt = await adapter.agentSend(sessionId, 'Reply with the single word: pong');
    const wait = await adapter.agentWait(receipt.requestId, 120);
    logger.info('turn outcome', { outcome: wait.outcome });
    if (wait.outcome === 'done') {
      const read = await adapter.agentRead(sessionId, 5);
      logger.info('reply', { text: read.entries.at(-1)?.text?.slice(0, 200) });
    }
  } else {
    try {
      await adapter.terminalSend(launched.handle, 'Reply with the single word: pong', { waitSubmitS: 10 });
      const idle = await adapter.terminalWaitIdle(launched.handle, 90_000);
      const waitRaw = idle.raw && typeof idle.raw === 'object' ? idle.raw : {};
      logger.info('terminal idle', { satisfied: idle.satisfied, blockedReason: waitRaw.wait?.blockedReason ?? null });
      let agent;
      for (let i = 0; i < 10 && !agent?.orcaSessionId; i += 1) {
        const agents = await adapter.listAgents(launched.worktreeId);
        agent = agents.find((row) => row.kind === 'terminal' && row.orcaSessionId);
        if (!agent?.orcaSessionId) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      logger.info('terminal agent lookup', { matched: Boolean(agent), hasSessionId: Boolean(agent?.orcaSessionId) });
      if (agent?.orcaSessionId) {
        const read = await adapter.agentRead(agent.orcaSessionId, 5);
        logger.info('reply', { state: read.state, entries: read.entries.length, text: read.entries.at(-1)?.text?.slice(0, 200) });
      }
    } catch (error) {
      // A fresh worktree makes the agent CLI ask a person to trust the folder;
      // Orca refuses to answer that prompt on an agent's behalf.
      logger.error('terminal path blocked', { message: error instanceof Error ? error.message : String(error) });
      logger.error('accept the workspace trust prompt once in Orca, then rerun the terminal smoke');
      process.exitCode = 2;
    }
    const closed = await adapter.terminalClose(launched.handle);
    logger.info('terminal closed', { status: closed.status });
  }
} finally {
  if (trustEntry && existsSync(trustPath)) {
    const text = readFileSync(trustPath, 'utf8');
    const block = `\n${trustMarker}\n[projects."${trustEntry}"]\ntrust_level = "trusted"\n`;
    if (text.includes(block)) {
      writeFileSync(trustPath, text.replace(block, ''));
      logger.info('temporary trust removed', { path: trustEntry });
    } else {
      logger.warn('temporary trust block not found; restoring the backup', { path: trustEntry });
      copyFileSync(trustBackup, trustPath);
    }
  }
  if (trustBackup && existsSync(trustBackup)) rmSync(trustBackup, { force: true });
  if (worktreeId) {
    let removed = spawnSync(orcaBin, ['worktree', 'rm', '--worktree', `id:${worktreeId}`, '--json'], { encoding: 'utf8' });
    if (removed.status !== 0) {
      logger.warn('worktree rm refused; retrying with --force on the throwaway worktree', { output: removed.stdout.slice(0, 300) });
      removed = spawnSync(orcaBin, ['worktree', 'rm', '--worktree', `id:${worktreeId}`, '--force', '--json'], { encoding: 'utf8' });
    }
    logger.info('worktree cleanup', { exitCode: removed.status, output: removed.stdout.slice(0, 300) });
  }
  if (repoId) {
    const hidden = spawnSync(orcaBin, ['repo', 'hide', '--repo', `id:${repoId}`, '--json'], { encoding: 'utf8' });
    logger.info('temp repo hidden', { exitCode: hidden.status, output: hidden.stdout.slice(0, 200) });
  }
  rmSync(root, { recursive: true, force: true });
}
