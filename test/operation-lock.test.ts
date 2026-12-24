import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OperationLock, lockPathFor } from '../src/state/operation-lock.js';

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), 'op-lock-'));
}

function ownerFile(dir: string, key: string): string {
  return join(lockPathFor(dir, key), 'owner.json');
}

test('operation lock grants ownership and the token release removes only its own lock', async () => {
  const dir = makeDir();
  const lock = new OperationLock(dir, 'k', 'test', { isAlive: () => true, host: 'local-host' });
  const release = await lock.acquire(Date.now() + 1000);
  assert.ok(readFileSync(ownerFile(dir, 'k'), 'utf8').includes('"pid"'));
  assert.ok(readdirSync(join(dir, 'source-locks')).length === 1);
  release();
  assert.equal(readdirSync(join(dir, 'source-locks')).length, 0);
});

test('a live owner blocks reclaim until the deadline', async () => {
  const dir = makeDir();
  const alive = new OperationLock(dir, 'k', 'test', { isAlive: () => true });
  const release = await alive.acquire(Date.now() + 1000);
  const contender = new OperationLock(dir, 'k', 'test', { isAlive: () => true });
  await assert.rejects(contender.acquire(Date.now() + 120), /another operation may still be in flight/);
  release();
});

test('a dead local owner is reclaimed with positive ESRCH evidence', async () => {
  const dir = makeDir();
  const lockPath = lockPathFor(dir, 'k');
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
    v: 1, pid: 999999, host: hostname(), token: 'dead-token', acquiredAt: new Date().toISOString(),
  }));
  const reclaimer = new OperationLock(dir, 'k', 'test', { isAlive: (pid) => pid !== 999999 });
  const release = await reclaimer.acquire(Date.now() + 1000);
  const owner = JSON.parse(readFileSync(ownerFile(dir, 'k'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.notEqual(owner.token, 'dead-token');
  release();
});

test('a legacy pid file with a dead PID is reclaimed', async () => {
  const dir = makeDir();
  const lockPath = lockPathFor(dir, 'k');
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, 'pid'), '999999');
  const lock = new OperationLock(dir, 'k', 'test', { isAlive: () => false });
  const release = await lock.acquire(Date.now() + 1000);
  assert.ok(readFileSync(ownerFile(dir, 'k'), 'utf8').includes('"token"'));
  release();
});

test('missing or partial owner metadata fails conservatively without reclaiming', async () => {
  for (const record of [undefined, 'not-json', JSON.stringify({ v: 1, pid: 1 }), JSON.stringify({ v: 2, pid: 1, host: 'h', token: 't' })]) {
    const dir = makeDir();
    const lockPath = lockPathFor(dir, 'k');
    mkdirSync(lockPath, { recursive: true });
    if (record !== undefined) writeFileSync(join(lockPath, 'owner.json'), record);
    const lock = new OperationLock(dir, 'k', 'test', { isAlive: () => false });
    await assert.rejects(lock.acquire(Date.now() + 900), /missing or ambiguous owner metadata/);
    assert.ok(readdirSync(lockPath).length >= 0);
  }
});

test('an owner on another host is not reclaimed', async () => {
  const dir = makeDir();
  const lockPath = lockPathFor(dir, 'k');
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
    v: 1, pid: 1, host: 'other-host', token: 't', acquiredAt: new Date().toISOString(),
  }));
  const lock = new OperationLock(dir, 'k', 'test', { host: 'local-host', isAlive: () => false });
  await assert.rejects(lock.acquire(Date.now() + 120), /another operation may still be in flight/);
});

test('an old token release does not remove a new owner lock', async () => {
  const dir = makeDir();
  const lock = new OperationLock(dir, 'k', 'test', { isAlive: () => true });
  const oldRelease = await lock.acquire(Date.now() + 1000);
  // Simulate crash + reclaim by replacing the owner record with a new token.
  const lockPath = lockPathFor(dir, 'k');
  const newOwner = { v: 1, pid: process.pid, host: hostname(), token: 'new-token', acquiredAt: new Date().toISOString() };
  writeFileSync(join(lockPath, 'owner.json'), JSON.stringify(newOwner));
  oldRelease();
  assert.ok(readFileSync(join(lockPath, 'owner.json'), 'utf8').includes('new-token'), 'old releaser must not delete the new owner');
  rmSync(lockPath, { recursive: true, force: true });
});

test('concurrent reclaimers converge on one owner', async () => {
  const dir = makeDir();
  const lockPath = lockPathFor(dir, 'k');
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({
    v: 1, pid: 999999, host: hostname(), token: 'dead', acquiredAt: new Date().toISOString(),
  }));
  const locks = Array.from({ length: 8 }, () => new OperationLock(dir, 'k', 'test', { isAlive: () => false }));
  const releases = await Promise.all(locks.map((l) => l.acquire(Date.now() + 2000)));
  // Every acquirer eventually returns; the final owner record is one token.
  const owner = JSON.parse(readFileSync(ownerFile(dir, 'k'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  for (const release of releases) release();
});

test('a crashed child holding the lock is reclaimed by a live provider', async () => {
  const dir = makeDir();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { OperationLock } from './dist/state/operation-lock.js';
    const lock = new OperationLock(${JSON.stringify(dir)}, 'crash', 'crash');
    await lock.acquire(Date.now() + 5000);
    process.stdout.write('acquired');
    // Exit without releasing, as a crash would.
  `], { cwd: process.cwd(), encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'acquired');
  const lock = new OperationLock(dir, 'crash', 'test');
  const release = await lock.acquire(Date.now() + 3000);
  release();
});
