import { randomUUID } from 'node:crypto';
import {
  closeSync,
  ftruncateSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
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

export interface FileLockProbes {
  host?: string;
  /**
   * Retained for diagnostics/tests. Acquisition uses the kernel lock and never
   * steals based on this predicate.
   */
  isAlive?: (pid: number) => boolean;
  /** Old directory-style lock paths that must never be mixed with this file lock. */
  legacyPaths?: readonly string[];
}

function isWouldBlock(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EWOULDBLOCK' || code === 'EAGAIN';
}

/**
 * Cross-process mutex backed by one stable file and advisory `flock(2)`.
 *
 * The kernel linearizes acquisition and releases the lock when the holder
 * exits or crashes. Release unlocks/closes only this holder's descriptor; it
 * never unlinks, renames or steals the shared file. The owner JSON is written
 * only after acquisition and is diagnostic, not a reclaim authority.
 */
export class FileLock {
  private readonly path: string;
  private readonly host: string;
  private readonly legacyPaths: readonly string[];

  constructor(path: string, private readonly label: string, probes: FileLockProbes = {}) {
    this.path = path;
    this.host = probes.host ?? hostname();
    this.legacyPaths = probes.legacyPaths ?? [];
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  async acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    this.assertNoLegacyLocks();
    let fd: number;
    try {
      fd = openSync(this.path, 'a+', 0o600);
    } catch (error) {
      throw new BridgeError(ErrorCodes.state_corrupt,
        `cannot open lock file for ${this.label}; refusing to use a non-file or unsupported path`, { cause: error });
    }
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
              `lock ${this.label} could not be acquired`, { cause: error });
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

  private assertNoLegacyLocks(): void {
    for (const legacyPath of this.legacyPaths) {
      let exists = false;
      try {
        lstatSync(legacyPath);
        exists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new BridgeError(ErrorCodes.state_corrupt,
            `cannot inspect legacy lock path for ${this.label}`, { cause: error });
        }
      }
      if (exists) {
        throw new BridgeError(ErrorCodes.state_corrupt,
          `legacy lock path for ${this.label} is present; old and new lock implementations cannot run together. Stop old providers and use an explicit idle-gated migration or a fresh state directory.`);
      }
    }
  }

  private timeout(): BridgeError {
    return new BridgeError(ErrorCodes.busy,
      `timed out waiting for coordinator ${this.label}; another operation may still be in flight`,
      { retryable: true });
  }
}
