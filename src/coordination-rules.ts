import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BridgeError, ErrorCodes } from './errors.js';

export const COORDINATION_RULES_MAX_BYTES = 64 * 1024;
export const BUNDLED_COORDINATION_RULES = new URL('../rules/bot-coordination.md', import.meta.url);

/** Loaded once from the release, never from an IM prompt or a Bot's private files.
 * The optional source exists so tests can exercise validation on their own
 * file instead of mutating the shared bundled asset. */
export function loadCoordinationRules(source: URL | string = BUNDLED_COORDINATION_RULES): { text: string; hash: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(source);
  } catch {
    throw new BridgeError(ErrorCodes.config_invalid, 'bundled rules/bot-coordination.md is unavailable');
  }
  if (bytes.length === 0 || bytes.length > COORDINATION_RULES_MAX_BYTES) {
    throw new BridgeError(ErrorCodes.config_invalid, 'bundled coordination rules must be nonempty and at most 64 KiB');
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || !text.trim()) {
    throw new BridgeError(ErrorCodes.config_invalid, 'bundled coordination rules must be valid, nonempty UTF-8');
  }
  return { text, hash: createHash('sha256').update(bytes).digest('hex') };
}
