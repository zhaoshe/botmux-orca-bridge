import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BridgeError, ErrorCodes } from '../errors.js';
import { validSourceKind, type SourceKind } from '../source-routing.js';
import { FileLock } from './file-lock.js';

export interface Reservation {
  runId: string;
  botName: string;
  subject: string;
  messageId?: string;
  /** Source-creation reservations distinguish intent from an actual send. */
  phase?: 'prepared' | 'sending';
  /** Exact source-turn identity; absent on legacy and non-source reservations. */
  generation?: number;
  requestTag?: string;
  topic?: string;
  sourceKeyHash?: string;
  sourceKind?: SourceKind;
  rulesHash?: string;
  root?: string;
}

/**
 * Per-key chat/title/source mutex plus its durable reservation.
 *
 * The mutex is a stable `.flock` file (kernel-released on crash); the `.json`
 * reservation is separate and survives an ambiguous remote outcome for exact
 * receipt reconciliation. A legacy `.lock` directory is never removed or
 * adopted: old and new lock implementations cannot safely run together.
 */
export class CoordinatorLock {
  private readonly base: string;
  private readonly mutex: FileLock;

  constructor(dir: string, kind: 'chat' | 'title' | 'source' | 'op', key: string, private readonly label: string,
    subdir: 'coordinator-locks' | 'source-locks' = 'coordinator-locks') {
    const parent = join(dir, subdir);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    this.base = join(parent, `${kind}-${createHash('sha256').update(key).digest('hex')}`);
    this.mutex = new FileLock(`${this.base}.flock`, label, {
      legacyPaths: [`${this.base}.lock`],
    });
  }

  async acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    return this.mutex.acquire(deadline, signal);
  }

  async pause(deadline: number, signal?: AbortSignal): Promise<void> {
    return this.mutex.pause(deadline, signal);
  }

  read(): Reservation | undefined {
    let text: string;
    try {
      text = readFileSync(`${this.base}.json`, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new BridgeError(ErrorCodes.state_corrupt,
        `invalid coordinator reservation for ${this.label}: ${(error as Error).message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BridgeError(ErrorCodes.state_corrupt, `invalid coordinator reservation for ${this.label}`);
    }
    const value = parsed as Reservation;
    if (typeof value.runId !== 'string' || !value.runId || typeof value.botName !== 'string' || !value.botName
      || typeof value.subject !== 'string' || !value.subject
      || (value.messageId !== undefined && (typeof value.messageId !== 'string' || !value.messageId))
      || (value.phase !== undefined && value.phase !== 'prepared' && value.phase !== 'sending')
      || (value.generation !== undefined
        && (!Number.isSafeInteger(value.generation) || value.generation < 1))
      || (value.requestTag !== undefined
        && (typeof value.requestTag !== 'string' || !value.requestTag || value.requestTag.length > 256))
      || (value.topic !== undefined
        && (typeof value.topic !== 'string' || !value.topic || value.topic.length > 256))
      || (value.sourceKeyHash !== undefined
        && (typeof value.sourceKeyHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceKeyHash)))
      || (value.sourceKind !== undefined && !validSourceKind(value.sourceKind))
      || (value.rulesHash !== undefined
        && (typeof value.rulesHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.rulesHash)))
      || (value.root !== undefined && (typeof value.root !== 'string' || !value.root || value.root.length > 4096))) {
      throw new BridgeError(ErrorCodes.state_corrupt, `invalid coordinator reservation for ${this.label}`);
    }
    return value;
  }

  write(value: Reservation): void {
    const temp = `${this.base}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, `${this.base}.json`);
  }

  clear(): void {
    rmSync(`${this.base}.json`, { force: true });
  }
}

/** Paths for a coordinator-lock key. Kept public for diagnostics and tests. */
export function coordinatorLockPaths(
  dir: string,
  kind: 'chat' | 'title' | 'source' | 'op',
  key: string,
  subdir: 'coordinator-locks' | 'source-locks' = 'coordinator-locks',
): { reservation: string; mutex: string; legacy: string } {
  const base = join(dir, subdir, `${kind}-${createHash('sha256').update(key).digest('hex')}`);
  return { reservation: `${base}.json`, mutex: `${base}.flock`, legacy: `${base}.lock` };
}
