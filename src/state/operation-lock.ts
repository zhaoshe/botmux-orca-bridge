import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { flockSync } from 'fs-ext';
import { BridgeError, ErrorCodes } from '../errors.js';

export interface LockOwnerMetadata {
  v: 1;
  pid: number;
  host: string;
  token: string;
  acquiredAt: string;
}

export type ProcessLiveness = 'alive' | 'dead' | 'unknown';

/** Classify signal(0) results. ESRCH is the only positive local-death proof. */
export function classifyKillError(error: unknown): ProcessLiveness {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ESRCH') return 'dead';
  if (code === 'EPERM') return 'alive';
  return 'unknown';
}

export function probeProcess(pid: number): ProcessLiveness {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    return classifyKillError(error);
  }
}

/** Conservative compatibility helper: unknown probe results are not death. */
export function defaultIsAlive(pid: number): boolean {
  return probeProcess(pid) !== 'dead';
}

export interface OperationLockProbes {
  host?: string;
  /**
   * Retained for diagnostics/tests. Acquisition uses the kernel lock and never
   * steals based on this predicate.
   */
  isAlive?: (pid: number) => boolean;
}

function isWouldBlock(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EWOULDBLOCK' || code === 'EAGAIN';
}

/**
 * Cross-process mutex for one source's full turn/handoff lifecycle.
 *
 * The mutual-exclusion token is an advisory `flock(2)` on one stable file.
 * The kernel linearizes acquisition and releases the lock when the holder
 * exits or crashes, so there is no age-based stealing and no read-then-rename
 * reclaim race. The owner JSON is diagnostic only and is replaced by the
 * lock holder after the kernel lock is acquired. Release unlocks and closes
 * only this open file description; it never deletes the shared lock file.
 */
export class OperationLock {
  private readonly path: string;
  private readonly host: string;

  constructor(
    dir: string,
    key: string,
    private readonly label: string,
    probes: OperationLockProbes = {},
  ) {
    const parent = join(dir, 'source-locks');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    this.path = join(parent, `op-${createHash('sha256').update(key).digest('hex')}.flock`);
    this.host = probes.host ?? hostname();
  }

  async acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const fd = openSync(this.path, 'a+', 0o600);
    let locked = false;
    try {
      for (;;) {
        signal?.throwIfAborted();
        if (Date.now() >= deadline) throw this.timeout();
        try {
          flockSync(fd, 'exnb');
          locked = true;
          break;
        } catch (error) {
          if (!isWouldBlock(error)) {
            throw new BridgeError(ErrorCodes.state_corrupt,
              `source operation lock ${this.label} could not be acquired`, { cause: error });
          }
          await sleep(Math.min(100, Math.max(1, deadline - Date.now())), undefined, { signal });
        }
      }

      const owner: LockOwnerMetadata = {
        v: 1,
        pid: process.pid,
        host: this.host,
        token: randomUUID(),
        acquiredAt: new Date().toISOString(),
      };
      ftruncateSync(fd, 0);
      writeSync(fd, JSON.stringify(owner));
      try {
        fsyncSync(fd);
      } catch {
        // Diagnostic durability is not part of exclusion.
      }

      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { flockSync(fd, 'un'); } catch { /* already released */ }
        try { closeSync(fd); } catch { /* idempotent release */ }
      };
    } catch (error) {
      if (locked) {
        try { flockSync(fd, 'un'); } catch { /* best effort */ }
      }
      try { closeSync(fd); } catch { /* best effort */ }
      throw error;
    }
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

export function lockPathFor(dir: string, keyHash: string): string {
  return join(dir, 'source-locks', `op-${createHash('sha256').update(keyHash).digest('hex')}.flock`);
}
