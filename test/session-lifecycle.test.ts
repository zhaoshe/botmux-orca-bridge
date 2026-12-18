import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Event } from '../src/protocol/types.js';

const providerBin = fileURLToPath(new URL('../../bin/botmux-orca-provider', import.meta.url));
const fakeOrca = fileURLToPath(new URL('../../test/fixtures/fake-orca/orca.mjs', import.meta.url));

interface HarnessOptions {
  surface?: 'chat' | 'terminal';
  env?: NodeJS.ProcessEnv;
  parentFromRepo?: boolean;
}

class Harness {
  readonly child: ChildProcess;
  readonly events: Event[] = [];
  readonly dir: string;
  readonly worldPath: string;
  readonly repoDir: string;
  stderr = '';
  private readonly waiters: Array<{ predicate: (event: Event) => boolean; resolve: (event: Event) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = [];

  constructor(options: HarnessOptions = {}) {
    this.dir = mkdtempSync(join(tmpdir(), 'bridge-lifecycle-'));
    this.worldPath = join(this.dir, 'world.json');
    this.repoDir = join(this.dir, 'repo');
    mkdirSync(this.repoDir, { recursive: true });
    execFileSync('git', ['init', '-q', this.repoDir]);
    this.child = spawn(process.execPath, [providerBin], {
      env: {
        ...process.env,
        ORCA_BIN: fakeOrca,
        ORCA_BRIDGE_STATE_DIR: join(this.dir, 'state'),
        ORCA_BRIDGE_SURFACE: options.surface ?? 'chat',
        ORCA_BRIDGE_WAIT_TIMEOUT_S: '2',
        ORCA_BRIDGE_MAX_TURN_WAIT_S: '6',
        ORCA_BRIDGE_POLL_MS: '50',
        ORCA_BRIDGE_DRAIN_TIMEOUT_S: '2',
        ORCA_BRIDGE_LOG_LEVEL: 'debug',
        FAKE_ORCA_WORLD: this.worldPath,
        ...(options.parentFromRepo ? { ORCA_BRIDGE_WORKTREE_MODE: 'child', ORCA_BRIDGE_PARENT_WORKTREE: `path:${realpathSync(this.repoDir)}` } : {}),
        ...(options.env ?? {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    const stdout = this.child.stdout!;
    const stderr = this.child.stderr!;
    stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Event);
        index = buffer.indexOf('\n');
      }
    });
    stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    this.child.on('exit', (code, signal) => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`provider exited (code ${code}, signal ${signal}) before the expected event; stderr: ${this.stderr}`));
      }
    });
  }

  private receive(event: Event): void {
    this.events.push(event);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  }

  send(command: Record<string, unknown>): void {
    this.child.stdin!.write(`${JSON.stringify({ protocol: 'botmux.remote-runner', version: 1, ...command })}\n`);
  }

  next(predicate: (event: Event) => boolean, timeoutMs = 8000): Promise<Event> {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error(`timed out waiting for event; got: ${JSON.stringify(this.events)}\nstderr: ${this.stderr}`));
      }, timeoutMs);
      const waiter = { predicate, resolve, reject, timer };
      this.waiters.push(waiter);
    });
  }

  world(): { worktrees: Array<{ id: string; path: string; isMainWorktree?: boolean; parentWorktreeId?: string }>; agents: Array<{ entries: unknown[] }>; terminals: Array<{ status: string; tail: string[] }>; calls: Array<{ args: string[] }> } {
    try {
      return JSON.parse(readFileSync(this.worldPath, 'utf8'));
    } catch {
      return { worktrees: [], agents: [], terminals: [], calls: [] };
    }
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
    await new Promise((resolve) => this.child.on('exit', resolve));
  }
}

const hello = (requestId: string) => ({ type: 'hello', requestId, sessionId: 's1', requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'] });
const start = (requestId: string, cwd: string) => ({ type: 'start', requestId, sessionId: 's1', cwd });
const turn = (requestId: string, turnId: string, content: string) => ({ type: 'turn', requestId, turnId, content });

test('handshake, start and turn complete with one worktree and one session', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    const helloEvent = await h.next((event) => event.type === 'hello');
    assert.equal(helloEvent.type, 'hello');
    if (helloEvent.type === 'hello') {
      assert.equal(helloEvent.provider, 'orca');
      assert.ok(!helloEvent.capabilities.includes('cancel'), 'chat surface must not advertise cancel');
    }
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    if (ready.type === 'ready') {
      assert.equal(ready.state.generation, 1);
      assert.equal(ready.state.provider, 'orca');
      assert.ok(ready.state.remoteSessionId);
      assert.ok(ready.state.agentThreadId);
    }
    h.send(turn('t1', 'turn-1', 'hello there'));
    const busy = await h.next((event) => event.type === 'status' && event.status === 'busy');
    assert.equal(busy.type, 'status');
    const final = await h.next((event) => event.type === 'final');
    assert.equal(final.type, 'final');
    if (final.type === 'final') {
      assert.equal(final.turnId, 'turn-1');
      assert.equal(final.content, 'Echo: hello there');
    }
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1);
    assert.equal(world.agents.length, 1);
    assert.equal(world.agents[0]?.entries.filter((entry) => (entry as { role: string }).role === 'user').length, 1);
  } finally {
    await h.close();
  }
});

test('a lost start reply is reconciled by name on the next start, never duplicated', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LOST_REPLY: 'worktree-create' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const failure = await h.next((event) => event.type === 'failure');
    assert.equal(failure.type, 'failure');
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 1, 'side effect happened exactly once');
    delete process.env.FAKE_ORCA_LOST_REPLY;
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type === 'ready') assert.equal(ready.state.generation, 1);
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1, 'reconcile adopted the existing worktree');
    assert.equal(world.calls.filter((call) => call.args.includes('create')).length, 1, 'create was issued once');
  } finally {
    await h.close();
  }
});

test('cancel stops a terminal turn and is verified as exited', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_TURN_DELAY_MS: '60000' } });
  try {
    h.send(hello('h1'));
    const helloEvent = await h.next((event) => event.type === 'hello');
    if (helloEvent.type === 'hello') assert.ok(helloEvent.capabilities.includes('cancel'));
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'cancel', requestId: 'c1' });
    const cancelled = await h.next((event) => event.type === 'failure' && event.status === 'cancelled');
    if (cancelled.type === 'failure') assert.equal(cancelled.turnId, 'turn-1');
    const closed = await h.next((event) => event.type === 'status' && event.status === 'closed');
    assert.equal(closed.type, 'status');
    assert.equal(h.world().terminals[0]?.status, 'exited');
    const waitsAtClose = terminalWaits(h).length;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(terminalWaits(h).length, waitsAtClose, 'no further terminal wait was issued after cancel');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'a cancelled turn reports no final');
  } finally {
    await h.close();
  }
});

test('cancel is refused honestly for a chat session', async () => {
  const h = new Harness({ surface: 'chat' });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send({ type: 'cancel', requestId: 'c1' });
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'cancel_unsupported');
  } finally {
    await h.close();
  }
});

test('detach and reattach keep the same generation', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    h.send({ type: 'detach', requestId: 'd1' });
    const detached = await h.next((event) => event.type === 'status' && event.status === 'detached');
    if (detached.type === 'status') assert.equal(detached.state?.generation, 1);
    h.send({ type: 'reattach', requestId: 'r1' });
    const reattached = await h.next((event) => event.type === 'status' && event.status === 'ready');
    if (reattached.type === 'status') assert.equal(reattached.state?.generation, 1);
    if (ready.type === 'ready') assert.equal(reattached.type === 'status' ? reattached.state?.remoteSessionId : undefined, ready.state.remoteSessionId);
  } finally {
    await h.close();
  }
});

test('resume rebuild advances the generation and creates a new worktree', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: ready.state, resumeMode: 'rebuild' });
    const rebuilt = await h.next((event) => event.type === 'ready' && event.state.generation === 2);
    assert.equal(rebuilt.type, 'ready');
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 2);
  } finally {
    await h.close();
  }
});

test('resume with a mismatched generation fails closed', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: { ...ready.state, generation: 7 } });
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'state_mismatch');
  } finally {
    await h.close();
  }
});

test('close-control resume refuses new turns', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: ready.state, resumeMode: 'close-control' });
    await h.next((event) => event.type === 'ready');
    h.send(turn('t9', 'turn-9', 'should not run'));
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'close_control');
  } finally {
    await h.close();
  }
});

test('invalid and unknown commands fail without touching Orca', async () => {
  const h = new Harness();
  try {
    h.child.stdin!.write('this is not json\n');
    h.send({ type: 'teleport', requestId: 'u1' });
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'unknown_command');
    assert.equal(h.world().calls.length, 0);
  } finally {
    await h.close();
  }
});

test('a shared wait outcome is reported as ambiguous, never as a final', async () => {
  const h = new Harness({ env: { FAKE_ORCA_WAIT_OUTCOME: 'shared' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'x'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') {
      assert.equal(failure.code, 'turn_shared');
      assert.equal(failure.status, 'ambiguous');
      assert.equal(failure.turnId, 'turn-1');
    }
    assert.equal(h.events.some((event) => event.type === 'final'), false);
  } finally {
    await h.close();
  }
});

test('a lost chat send reply is replayed on turn retry, never sent twice', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LOST_REPLY: 'agent-send' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'hello once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.status, 'ambiguous');
      assert.equal(lost.retryable, true);
      assert.equal(lost.turnId, 'turn-1');
    }
    assert.equal(userEntries(h).length, 1);
    h.send(turn('t1b', 'turn-1', 'hello once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: hello once');
    assert.equal(userEntries(h).length, 1, 'retry replayed instead of sending again');
    const sends = h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'send');
    assert.equal(sends.length, 2);
    assert.ok(sends[1]?.args.includes('--retry-request'), 'second send carried the retry id');
  } finally {
    await h.close();
  }
});

test('a lost terminal send reply is replayed on turn retry, never sent twice', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_LOST_REPLY: 'terminal-send' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'run once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.retryable, true);
    }
    assert.equal(h.world().terminals[0]?.tail.length, 1);
    h.send(turn('t1b', 'turn-1', 'run once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: run once');
    assert.equal(h.world().terminals[0]?.tail.length, 1, 'retry replayed instead of typing again');
    const sends = h.world().calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'send');
    assert.ok(sends[1]?.args.includes('--retry-request'), 'second terminal send carried the retry id');
  } finally {
    await h.close();
  }
});

test('a lost reply without a retry id refuses to resend the same turn', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LOST_REPLY: 'agent-send', FAKE_ORCA_LOST_REPLY_SILENT: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'cannot prove'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    await h.next((event) => event.type === 'failure');
    h.send(turn('t1b', 'turn-1', 'cannot prove'));
    const refused = await h.next((event) => event.type === 'failure' && event.requestId === 't1b');
    if (refused.type === 'failure') {
      assert.equal(refused.code, 'send_failed');
      assert.equal(refused.status, 'ambiguous');
    }
    assert.equal(h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'send').length, 1, 'no second send was issued');
  } finally {
    await h.close();
  }
});

function userEntries(h: Harness): unknown[] {
  return (h.world().agents[0]?.entries ?? []).filter((entry) => (entry as { role: string }).role === 'user');
}

test('a timed-out turn is re-waited on retry, never sent again', async () => {
  const h = new Harness({ env: { FAKE_ORCA_TURN_DELAY_MS: '2500', ORCA_BRIDGE_MAX_TURN_WAIT_S: '2', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'slow reply'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const timeout = await h.next((event) => event.type === 'failure');
    if (timeout.type === 'failure') {
      assert.equal(timeout.code, 'turn_timeout');
      assert.equal(timeout.retryable, true);
    }
    assert.equal(sends(h).length, 1);
    h.send(turn('t1b', 'turn-1', 'slow reply'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: slow reply');
    assert.equal(sends(h).length, 1, 'retry re-waited instead of sending again');
    assert.equal(userEntries(h).length, 1);
    assert.ok(h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'wait').length >= 3);
  } finally {
    await h.close();
  }
});

test('a shared wait outcome is re-waited on retry, never sent again', async () => {
  const h = new Harness({ env: { FAKE_ORCA_WAIT_OUTCOME: 'shared' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'x'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const first = await h.next((event) => event.type === 'failure');
    if (first.type === 'failure') assert.equal(first.retryable, true);
    h.send(turn('t1b', 'turn-1', 'x'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const second = await h.next((event) => event.type === 'failure' && event.requestId === undefined);
    if (second.type === 'failure') assert.equal(second.code, 'turn_shared');
    assert.equal(sends(h).length, 1, 'retry re-waited instead of sending again');
    assert.equal(userEntries(h).length, 1);
  } finally {
    await h.close();
  }
});

test('a timed-out terminal turn keeps its prompt request id and re-waits on retry', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_TURN_DELAY_MS: '2500', ORCA_BRIDGE_MAX_TURN_WAIT_S: '2', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'slow terminal'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const timeout = await h.next((event) => event.type === 'failure');
    if (timeout.type === 'failure') assert.equal(timeout.code, 'turn_timeout');
    const stateFile = readFileSync(join(h.dir, 'state', readdirSync(join(h.dir, 'state'))[0] ?? ''), 'utf8');
    const saved = JSON.parse(stateFile) as { lastTurn?: { requestId?: string; phase: string } };
    assert.equal(saved.lastTurn?.phase, 'waiting');
    assert.match(saved.lastTurn?.requestId ?? '', /^req-[a-f0-9-]+$/, 'the real prompt request id was persisted');
    h.send(turn('t1b', 'turn-1', 'slow terminal'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: slow terminal');
    assert.equal(h.world().calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'send').length, 1, 'retry re-waited instead of typing again');
  } finally {
    await h.close();
  }
});

test('a terminal turn resolves the transcript when agent rows carry no terminal handle', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_NO_TERMINAL_HANDLE: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'pong please'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: pong please');
  } finally {
    await h.close();
  }
});

test('reattach accepts a sleeping terminal and only treats an orphaned one as gone', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_SLEEPING: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    h.send({ type: 'reattach', requestId: 'r1' });
    const ready = await h.next((event) => event.type === 'status' && event.status === 'ready');
    assert.equal(ready.type, 'status');
    assert.equal(h.events.some((event) => event.type === 'failure' && event.code === 'remote_gone'), false, 'a sleeping terminal is not remote_gone');
  } finally {
    await h.close();
  }
});

test('cancel fails closed when the close receipt does not prove a stop', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_CLOSE_UNPROVEN: '1', FAKE_ORCA_TURN_DELAY_MS: '60000' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'cancel', requestId: 'c1' });
    const failure = await h.next((event) => event.type === 'failure' && event.requestId === 'c1');
    if (failure.type === 'failure') assert.equal(failure.code, 'cancel_unproven');
    assert.equal(h.events.some((event) => event.type === 'status' && event.status === 'closed'), false, 'cancel never claimed closed');
    const timeout = await h.next((event) => event.type === 'failure' && event.code === 'turn_timeout');
    assert.equal(timeout.type, 'failure', 'the turn kept waiting normally and reached its own timeout');
    assert.ok(terminalWaits(h).length >= 2, 'waits continued after the refused cancel');
  } finally {
    await h.close();
  }
});

test('child mode adopts a lost launch by name instead of creating a second child', async () => {
  const h = new Harness({ parentFromRepo: true, env: { FAKE_ORCA_LOST_REPLY: 'worktree-create' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'failure');
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 1);
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1, 'the second start adopted the child worktree');
    assert.equal(world.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'create').length, 1);
  } finally {
    await h.close();
  }
});

test('existing mode fails closed when a lost launch left no retry id', async () => {
  const h = new Harness({ env: { ORCA_BRIDGE_WORKTREE_MODE: 'existing', FAKE_ORCA_LOST_REPLY: 'agent-launch', FAKE_ORCA_LOST_REPLY_SILENT: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'failure');
    assert.equal(h.world().agents.length, 1);
    h.send(start('s2', h.repoDir));
    const failure = await h.next((event) => event.type === 'failure' && event.requestId === 's2');
    if (failure.type === 'failure') assert.equal(failure.code, 'reconcile_failed');
    assert.equal(h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'launch').length, 1, 'no second session was launched');
    assert.equal(h.world().agents.length, 1);
  } finally {
    await h.close();
  }
});

test('detach aborts the local wait of an in-flight turn', async () => {
  const h = new Harness({ env: { FAKE_ORCA_TURN_DELAY_MS: '60000', ORCA_BRIDGE_MAX_TURN_WAIT_S: '6', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long running'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const waits = h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'wait').length;
    assert.equal(waits, 1, 'no further wait calls were issued after detach');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'an abandoned turn reports no final');
  } finally {
    await h.close();
  }
});

test('detach stops the terminal wait loop of an in-flight turn', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_TURN_DELAY_MS: '60000', ORCA_BRIDGE_MAX_TURN_WAIT_S: '6', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long terminal job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    const waitsAtDetach = terminalWaits(h).length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(terminalWaits(h).length, waitsAtDetach, 'no further terminal wait was issued after detach');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'an abandoned terminal turn reports no final');
  } finally {
    await h.close();
  }
});

function sends(h: Harness): Array<{ args: string[] }> {
  return h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'send');
}

function terminalWaits(h: Harness): Array<{ args: string[] }> {
  return h.world().calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'wait');
}

test('child mode creates a child worktree under the configured parent', async () => {
  const h = new Harness({ parentFromRepo: true });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type === 'ready') {
      assert.ok(ready.state.remoteSessionId, 'child worktree has a remote session id');
      assert.ok(ready.state.providerState?.worktreeId, 'child worktree id is recorded');
    }
    const world = h.world();
    const main = world.worktrees.find((row) => row.isMainWorktree);
    const child = world.worktrees.find((row) => !row.isMainWorktree);
    assert.ok(main && child, 'main and child worktrees exist');
    assert.equal(child.parentWorktreeId, main.id, 'child is linked to the parent worktree');
    assert.equal(world.calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'launch').length, 0, 'child mode does not use agent launch');
    const create = world.calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'create');
    assert.ok(create?.args.includes('--parent-worktree'), 'create named the parent worktree');
    assert.ok(!create?.args.includes('--no-parent'));
  } finally {
    await h.close();
  }
});

test('an unknown launch outcome is reconciled on the next start without duplicating the worktree', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LAUNCH_UNKNOWN: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') {
      assert.equal(failure.status, 'ambiguous');
      assert.equal(failure.retryable, true);
    }
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 1, 'side effect happened once');
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1, 'replay did not create a second worktree');
    assert.equal(world.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'create').length, 1, 'the second start adopted the worktree instead of creating again');
  } finally {
    await h.close();
  }
});
