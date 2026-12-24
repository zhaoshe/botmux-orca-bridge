import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError, ErrorCodes } from '../errors.js';

export interface Reservation {
  runId: string;
  botName: string;
  subject: string;
  messageId?: string;
  /** Source-creation reservations distinguish intent from an actual send. */
  phase?: 'prepared' | 'sending';
}

/** The mutex serializes local operations; the reservation survives an ambiguous remote outcome. */
export class CoordinatorLock {
  private readonly base: string;

  constructor(dir: string, kind: 'chat' | 'title' | 'source' | 'op', key: string, private readonly label: string,
    subdir: 'coordinator-locks' | 'source-locks' = 'coordinator-locks') {
    const parent = join(dir, subdir);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    this.base = join(parent, `${kind}-${createHash('sha256').update(key).digest('hex')}`);
  }

  async acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    const path = `${this.base}.lock`;
    for (;;) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw this.timeout();
      try {
        mkdirSync(path, { mode: 0o700 });
        return () => rmdirSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await this.pause(deadline, signal);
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

  read(): Reservation | undefined {
    let text: string;
    try {
      text = readFileSync(`${this.base}.json`, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const value = JSON.parse(text) as Reservation;
    if (!value || !value.runId || !value.botName || !value.subject) {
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
