import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError, ErrorCodes } from '../errors.js';

export interface LockOwnerMetadata {
  v: 1;
  pid: number;
  host: string;
  token: string;
  acquiredAt: string;
}

export interface OperationLockProbes {
  /** Positive liveness probe: true when the owner PID is still running. */
  isAlive?: (pid: number) => boolean;
  host?: string;
}

/**
 * Cross-process mutex for one source's full turn/handoff lifecycle. Unlike the
 * bare chat/title locks, the operation lock records its owner so a crashed
 * holder can be reclaimed only on positive evidence that the same local owner
 * is gone. Age/timeout alone never justifies reclaim, and a release never
 * removes a lock owned by a different token.
 */
export class OperationLock {
  private readonly path: string;
  private readonly ownerFile: string;
  private readonly legacyPidFile: string;
  private readonly host: string;
  private readonly isAlive: (pid: number) => boolean;

  constructor(dir: string, key: string, private readonly label: string, probes: OperationLockProbes = {}) {
    const parent = join(dir, 'source-locks');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    this.path = join(parent, `op-${createHash('sha256').update(key).digest('hex')}.lock`);
    this.ownerFile = join(this.path, 'owner.json');
    this.legacyPidFile = join(this.path, 'pid');
    this.host = probes.host ?? hostname();
    this.isAlive = probes.isAlive ?? defaultIsAlive;
  }

  async acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    let missingSince: number | undefined;
    for (;;) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw this.timeout();
      try {
        mkdirSync(this.path, { mode: 0o700 });
        return this.writeOwnerAndRelease();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const decision = this.inspectAndMaybeReclaim();
      if (decision === 'reclaimed') continue;
      if (decision === 'invalid') {
        throw new BridgeError(ErrorCodes.state_corrupt,
          `source operation lock ${this.label} has missing or ambiguous owner metadata; refusing to reclaim it`);
      }
      if (decision === 'missing') {
        // The creator may be between mkdir and its atomic owner write. Give it a
        // short bounded grace; a persistently empty lock is ambiguous and fails.
        missingSince ??= Date.now();
        if (Date.now() - missingSince >= 400) {
          throw new BridgeError(ErrorCodes.state_corrupt,
            `source operation lock ${this.label} has missing or ambiguous owner metadata; refusing to reclaim it`);
        }
      } else {
        missingSince = undefined;
      }
      // Live owner or an unverifiable remote host: wait until the deadline.
      await this.pause(deadline, signal);
    }
  }

  /** Read the owner record; return the reclaim decision for an existing lock. */
  private inspectAndMaybeReclaim(): 'reclaimed' | 'live' | 'missing' | 'invalid' {
    const owner = this.readOwner();
    if (owner === 'missing') return 'missing';
    if (!owner) return 'invalid';
    if (owner.host !== this.host) return 'live'; // Cannot verify a remote owner.
    if (this.isAlive(owner.pid)) return 'live';
    return this.reclaim(owner);
  }

  private readOwner(): LockOwnerMetadata | 'missing' | undefined {
    let text: string | undefined;
    try {
      text = readFileSync(this.ownerFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        text = readFileSync(this.legacyPidFile, 'utf8');
      } catch (legacyError) {
        if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
        throw legacyError;
      }
      const pid = Number(text.trim());
      if (!Number.isInteger(pid) || pid <= 0) return undefined; // invalid pid file
      return { v: 1, pid, host: this.host, token: `legacy-${pid}`, acquiredAt: new Date(0).toISOString() };
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!value || typeof value !== 'object') return undefined;
    const o = value as Record<string, unknown>;
    if (o.v !== 1 || typeof o.pid !== 'number' || !Number.isInteger(o.pid) || o.pid <= 0
      || typeof o.host !== 'string' || o.host.length === 0
      || typeof o.token !== 'string' || o.token.length === 0) {
      return undefined;
    }
    return o as unknown as LockOwnerMetadata;
  }

  /** Atomically move a dead owner's lock aside; only one reclaimer wins. */
  private reclaim(owner: LockOwnerMetadata): 'reclaimed' {
    const claimPath = `${this.path}.reclaim-${process.pid}-${randomUUID()}`;
    try {
      renameSync(this.path, claimPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'reclaimed'; // Another reclaimer won.
      throw error;
    }
    try {
      rmSync(claimPath, { recursive: true, force: true });
    } catch {
      // The moved-aside directory is harmless; a later acquisition ignores it.
    }
    // The rename proved the previous owner is gone; create our own lock next.
    void owner;
    return 'reclaimed';
  }

  private writeOwnerAndRelease(): () => void {
    const token = randomUUID();
    const owner: LockOwnerMetadata = {
      v: 1, pid: process.pid, host: this.host, token, acquiredAt: new Date().toISOString(),
    };
    const temp = join(this.path, `owner.${process.pid}.tmp`);
    writeFileSync(temp, JSON.stringify(owner), { mode: 0o600 });
    renameSync(temp, this.ownerFile);
    return () => this.release(token);
  }

  /** Release only if this process still owns the lock (token matches). */
  release(token: string): void {
    let current: LockOwnerMetadata | undefined;
    try {
      current = JSON.parse(readFileSync(this.ownerFile, 'utf8')) as LockOwnerMetadata;
    } catch {
      // No owner record: never remove a directory we cannot identify.
      return;
    }
    if (current?.token !== token) return;
    rmSync(this.path, { recursive: true, force: true });
  }

  async pause(deadline: number, signal?: AbortSignal): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw this.timeout();
    await sleep(Math.min(100, remaining), undefined, { signal });
  }

  private timeout(): BridgeError {
    return new BridgeError(ErrorCodes.busy,
      `timed out waiting for coordinator ${this.label}; another operation may still be in flight`,
      { retryable: true });
  }
}

/** Positive liveness via signal 0; EPERM means the process exists but is not signalable. */
export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function lockPathFor(dir: string, keyHash: string): string {
  return join(dir, 'source-locks', `op-${createHash('sha256').update(keyHash).digest('hex')}.lock`);
}

