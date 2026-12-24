import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  OperationLock,
  classifyKillError,
  defaultIsAlive,
  legacyLockPathFor,
  lockPathFor,
  probeProcess,
} from '../src/state/operation-lock.js';

const childFixture = new URL('../../test/fixtures/op-lock-race-child.mjs', import.meta.url);

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), 'op-lock-'));
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.on('exit', resolve);
    child.on('error', reject);
  });
}

interface TraceSummary {
  enters: number;
  exits: number;
  errors: number;
  maxActive: number;
  finalActive: number;
}

function summarizeTrace(logPath: string): TraceSummary {
  const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  let active = 0;
  let maxActive = 0;
  let enters = 0;
  let exits = 0;
  let errors = 0;
  for (const line of lines) {
    if (line.startsWith('enter ')) {
      active += 1;
      enters += 1;
      maxActive = Math.max(maxActive, active);
    } else if (line.startsWith('exit ')) {
      active -= 1;
      exits += 1;
    } else if (line.startsWith('error ')) {
      errors += 1;
    }
  }
  return { enters, exits, errors, maxActive, finalActive: active };
}

async function runRace(options: { count: number; rounds?: number; holdMs?: number; barrier?: boolean }): Promise<TraceSummary[]> {
  const summaries: TraceSummary[] = [];
  for (let round = 0; round < (options.rounds ?? 1); round += 1) {
    const dir = makeDir();
    const logPath = join(dir, 'events.log');
    const barrierDir = options.barrier ? mkdtempSync(join(tmpdir(), 'op-lock-barrier-')) : undefined;
    const children = Array.from({ length: options.count }, () => spawn(
      process.execPath,
      [
        childFixture.pathname,
        dir,
        'race',
        logPath,
        String(options.holdMs ?? 20),
        barrierDir ?? '',
        String(options.count),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    ));
    const codes = await Promise.all(children.map(waitForExit));
    assert.deepEqual(codes, Array(options.count).fill(0), 'all lock children should exit cleanly');
    const summary = summarizeTrace(logPath);
    assert.equal(summary.errors, 0);
    assert.equal(summary.enters, options.count);
    assert.equal(summary.exits, options.count);
    assert.equal(summary.finalActive, 0);
    assert.equal(summary.maxActive, 1, 'concurrent lock holders must never overlap');
    summaries.push(summary);
  }
  return summaries;
}

test('kernel lock grants ownership, records metadata and keeps the stable lock file', async () => {
  const dir = makeDir();
  const lock = new OperationLock(dir, 'k', 'test', { host: 'local-host' });
  const release = await lock.acquire(Date.now() + 1000);
  const path = lockPathFor(dir, 'k');
  assert.equal(existsSync(path), true);
  const owner = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(owner.v, 1);
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.host, 'local-host');
  assert.match(owner.token, /^[0-9a-f-]{36}$/);
  release();
  assert.equal(existsSync(path), true, 'release closes the fd but does not race-delete the shared file');
});

test('a live owner blocks contenders until the deadline', async () => {
  const dir = makeDir();
  const owner = new OperationLock(dir, 'k', 'test');
  const release = await owner.acquire(Date.now() + 1000);
  const contender = new OperationLock(dir, 'k', 'test');
  await assert.rejects(contender.acquire(Date.now() + 120), /another operation may still be in flight/);
  release();
});

test('kill-error classification treats ESRCH as dead and unknown errors conservatively', () => {
  assert.equal(classifyKillError({ code: 'ESRCH' }), 'dead');
  assert.equal(classifyKillError({ code: 'EPERM' }), 'alive');
  assert.equal(classifyKillError({ code: 'EINVAL' }), 'unknown');
  assert.equal(defaultIsAlive(999_999), false);
  assert.equal(probeProcess(999_999), 'dead');
});

test('twelve synchronized processes have at most one active owner', async () => {
  const summaries = await runRace({ count: 12, holdMs: 30, barrier: true });
  const summary = summaries[0];
  assert.ok(summary);
  assert.equal(summary.maxActive, 1);
});

test('repeated multiprocess contention remains exclusive', async () => {
  const summaries = await runRace({ count: 8, rounds: 3, holdMs: 15, barrier: true });
  assert.equal(summaries.length, 3);
  for (const summary of summaries) assert.equal(summary.maxActive, 1);
});

test('a crashed child releases the kernel lock without time-based stealing', async () => {
  const dir = makeDir();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { OperationLock } from './dist/state/operation-lock.js';
    const lock = new OperationLock(${JSON.stringify(dir)}, 'crash', 'crash');
    await lock.acquire(Date.now() + 5000);
    process.stdout.write('acquired');
  `], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'acquired');
  const replacement = new OperationLock(dir, 'crash', 'test');
  const release = await replacement.acquire(Date.now() + 3000);
  release();
});

test('an old release cannot remove or replace a newer owner instance', async () => {
  const dir = makeDir();
  const oldLock = new OperationLock(dir, 'release', 'old');
  const oldRelease = await oldLock.acquire(Date.now() + 1000);
  const oldPath = lockPathFor(dir, 'release');
  const oldToken = JSON.parse(readFileSync(oldPath, 'utf8')).token;

  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { OperationLock, lockPathFor } from './dist/state/operation-lock.js';
    const dir = ${JSON.stringify(dir)};
    const lock = new OperationLock(dir, 'release', 'child');
    console.log('waiting');
    const release = await lock.acquire(Date.now() + 5000);
    const owner = JSON.parse(readFileSync(lockPathFor(dir, 'release'), 'utf8'));
    console.log('acquired ' + owner.token);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
  `], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });

  let output = '';
  child.stdout?.on('data', (chunk) => { output += chunk.toString(); });
  await new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (output.includes('waiting')) { clearInterval(timer); resolve(); }
    }, 10);
    setTimeout(() => { clearInterval(timer); reject(new Error('child did not wait')); }, 3000);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  oldRelease();
  const code = await waitForExit(child);
  assert.equal(code, 0, child.stderr?.toString());
  const match = output.match(/acquired ([0-9a-f-]{36})/);
  assert.ok(match, output);
  const newToken = match?.[1] ?? '';
  assert.notEqual(newToken, oldToken);
  assert.equal(JSON.parse(readFileSync(oldPath, 'utf8')).token, newToken);
  oldRelease(); // idempotent stale release must not affect the new instance
  assert.equal(JSON.parse(readFileSync(oldPath, 'utf8')).token, newToken);
});

test('a legacy operation-lock directory fails closed and is not reclaimed', async () => {
  const dir = makeDir();
  const legacy = legacyLockPathFor(dir, 'legacy');
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'pid'), '999999');
  const lock = new OperationLock(dir, 'legacy', 'legacy');
  await assert.rejects(lock.acquire(Date.now() + 1000), /legacy lock path/);
  assert.equal(existsSync(legacy), true);
  assert.equal(existsSync(lockPathFor(dir, 'legacy')), false);
});
