import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { FileLock, type FileLockProbes } from './file-lock.js';

export {
  FileLock,
  classifyKillError,
  defaultIsAlive,
  probeProcess,
} from './file-lock.js';
export type {
  FileLockProbes,
  LockOwnerMetadata,
  ProcessLiveness,
} from './file-lock.js';

export type OperationLockProbes = FileLockProbes;

function lockName(dir: string, key: string, extension: 'flock' | 'lock'): string {
  return join(dir, 'source-locks', `op-${createHash('sha256').update(key).digest('hex')}.${extension}`);
}

/** Full-lifecycle mutex for one source key. The path keeps the historical
 * double-hash derivation: callers pass the 64-hex source key hash and the
 * lock file hashes that value again. */
export class OperationLock extends FileLock {
  constructor(
    dir: string,
    key: string,
    label: string,
    probes: OperationLockProbes = {},
  ) {
    super(lockName(dir, key, 'flock'), label, {
      ...probes,
      legacyPaths: [lockName(dir, key, 'lock')],
    });
  }
}

export function lockPathFor(dir: string, keyHash: string): string {
  return lockName(dir, keyHash, 'flock');
}

export function legacyLockPathFor(dir: string, keyHash: string): string {
  return lockName(dir, keyHash, 'lock');
}
