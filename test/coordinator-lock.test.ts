import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CoordinatorLock, coordinatorLockPaths } from '../src/state/coordinator-lock.js';

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), 'coordinator-lock-'));
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    child.on('exit', resolve);
    child.on('error', reject);
  });
}

function traceSummary(path: string): { enters: number; exits: number; maxActive: number; finalActive: number } {
  let active = 0;
  let maxActive = 0;
  let enters = 0;
  let exits = 0;
  for (const line of readFileSync(path, 'utf8').trim().split('\n').filter(Boolean)) {
    if (line.startsWith('enter ')) {
      active += 1;
      enters += 1;
      maxActive = Math.max(maxActive, active);
    } else if (line.startsWith('exit ')) {
      active -= 1;
      exits += 1;
    }
  }
  return { enters, exits, maxActive, finalActive: active };
}

test('CoordinatorLock keeps its flock mutex separate from the durable reservation', async () => {
  const dir = makeDir();
  const lock = new CoordinatorLock(dir, 'chat', 'chat-one', 'chat chat-one');
  const paths = coordinatorLockPaths(dir, 'chat', 'chat-one');
  const reservation = { runId: 'run_one', botName: 'test-bot', subject: 'botmux: turn one', messageId: 'msg_one' };
  const release = await lock.acquire(Date.now() + 1000);
  lock.write(reservation);
  assert.deepEqual(lock.read(), reservation);
  assert.equal(existsSync(paths.mutex), true);
  assert.equal(existsSync(paths.reservation), true);
  assert.equal(existsSync(paths.legacy), false);
  release();
  assert.equal(existsSync(paths.mutex), true, 'release never unlinks the stable mutex file');
  assert.deepEqual(lock.read(), reservation, 'the reservation survives mutex release');

  const replacement = new CoordinatorLock(dir, 'chat', 'chat-one', 'chat chat-one');
  const releaseReplacement = await replacement.acquire(Date.now() + 1000);
  assert.deepEqual(replacement.read(), reservation);
  replacement.clear();
  assert.equal(replacement.read(), undefined);
  releaseReplacement();
});

test('CoordinatorLock live contender, abort, expired deadline and duplicate release are safe', async () => {
  const dir = makeDir();
  const owner = new CoordinatorLock(dir, 'chat', 'chat-one', 'chat chat-one');
  const release = await owner.acquire(Date.now() + 1000);
  const contender = new CoordinatorLock(dir, 'chat', 'chat-one', 'chat chat-one');
  await assert.rejects(contender.acquire(Date.now() + 120), /another operation may still be in flight/);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(contender.acquire(Date.now() + 1000, aborted.signal), /abort/i);
  await assert.rejects(new CoordinatorLock(dir, 'chat', 'chat-one', 'chat chat-one').acquire(Date.now() - 1), /busy|another operation/);

  release();
  const replacement = new CoordinatorLock(dir, 'chat', 'chat-one', 'chat chat-one');
  const releaseReplacement = await replacement.acquire(Date.now() + 1000);
  release(); // duplicate old release must not release the replacement
  await assert.rejects(contender.acquire(Date.now() + 120), /another operation may still be in flight/);
  releaseReplacement();
});

test('CoordinatorLock child SIGKILL releases the kernel mutex and leaves reservation reconciliation', async () => {
  const dir = makeDir();
  const paths = coordinatorLockPaths(dir, 'chat', 'crash-chat');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { CoordinatorLock } from './dist/state/coordinator-lock.js';
    const lock = new CoordinatorLock(${JSON.stringify(dir)}, 'chat', 'crash-chat', 'crash-chat');
    const release = await lock.acquire(Date.now() + 5000);
    lock.write({ runId: 'run_crash', botName: 'test-bot', subject: 'botmux: turn crash', messageId: 'msg_crash' });
    process.stdout.write('acquired');
    await new Promise(() => {});
    release();
  `], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk) => { output += chunk.toString(); });
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (output.includes('acquired')) { clearInterval(timer); resolve(); }
    }, 10);
    setTimeout(() => { clearInterval(timer); reject(new Error(`child did not acquire: ${output}`)); }, 5000);
  });
  child.kill('SIGKILL');
  await waitForExit(child);
  const lock = new CoordinatorLock(dir, 'chat', 'crash-chat', 'crash-chat');
  const release = await lock.acquire(Date.now() + 2000);
  assert.deepEqual(lock.read(), { runId: 'run_crash', botName: 'test-bot', subject: 'botmux: turn crash', messageId: 'msg_crash' });
  assert.equal(existsSync(paths.mutex), true);
  lock.clear();
  release();
});

test('CoordinatorLock concurrent contenders have maxActive one', async () => {
  const dir = makeDir();
  const logPath = join(dir, 'events.log');
  const barrierDir = join(dir, 'barrier');
  mkdirSync(barrierDir);
  const count = 6;
  const script = `
    import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { CoordinatorLock } from './dist/state/coordinator-lock.js';
    const dir = ${JSON.stringify(dir)};
    const logPath = ${JSON.stringify(logPath)};
    const barrierDir = ${JSON.stringify(barrierDir)};
    const count = ${count};
    writeFileSync(join(barrierDir, process.pid + '.ready'), '1');
    while (readdirSync(barrierDir).filter((name) => name.endsWith('.ready')).length < count) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    const lock = new CoordinatorLock(dir, 'chat', 'race', 'race');
    const release = await lock.acquire(Date.now() + 5000);
    appendFileSync(logPath, 'enter ' + process.pid + '\\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    appendFileSync(logPath, 'exit ' + process.pid + '\\n');
    release();
  `;
  const children = Array.from({ length: count }, () => spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const codes = await Promise.all(children.map(waitForExit));
  assert.deepEqual(codes, Array(count).fill(0));
  const summary = traceSummary(logPath);
  assert.equal(summary.enters, count);
  assert.equal(summary.exits, count);
  assert.equal(summary.maxActive, 1);
  assert.equal(summary.finalActive, 0);
});

test('legacy CoordinatorLock directories fail closed without removal or mixed-version locking', async () => {
  const dir = makeDir();
  const paths = coordinatorLockPaths(dir, 'chat', 'legacy-chat');
  mkdirSync(paths.legacy, { recursive: true });
  writeFileSync(join(paths.legacy, 'old-owner-marker'), 'legacy');
  const lock = new CoordinatorLock(dir, 'chat', 'legacy-chat', 'legacy-chat');
  await assert.rejects(lock.acquire(Date.now() + 1000), /legacy lock path/);
  assert.equal(existsSync(paths.legacy), true, 'legacy directory is never removed or assumed stale');
  assert.equal(existsSync(paths.mutex), false, 'new flock is not created while a legacy lock exists');
});
