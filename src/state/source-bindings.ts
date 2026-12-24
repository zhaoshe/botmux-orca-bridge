import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHAT_UUID } from '../config.js';
import { BridgeError, ErrorCodes } from '../errors.js';
import { validSourceKind, type SourceKind } from '../source-routing.js';

/** One bridge-owned mapping from a source key hash to its Orca conversation.
 * Only the key hash is stored; raw Feishu identifiers stay in memory. */
export interface SourceBinding {
  version: 1;
  keyHash: string;
  kind: SourceKind;
  chatId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

const KEY_HASH_RE = /^[a-f0-9]{64}$/;

function validateBinding(value: unknown): SourceBinding {
  if (typeof value !== 'object' || value === null) {
    throw new BridgeError(ErrorCodes.state_corrupt, 'source binding is not an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || typeof raw.keyHash !== 'string' || !KEY_HASH_RE.test(raw.keyHash)
    || !validSourceKind(raw.kind) || typeof raw.chatId !== 'string' || !CHAT_UUID.test(raw.chatId)
    || typeof raw.title !== 'string' || raw.title.length === 0 || raw.title.length > 200
    || typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') {
    throw new BridgeError(ErrorCodes.state_corrupt, 'source binding is missing required fields');
  }
  return {
    version: 1,
    keyHash: raw.keyHash,
    kind: raw.kind,
    chatId: raw.chatId,
    title: raw.title,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/** Structured, per-source-key binding files under `<stateDir>/source-bindings`.
 * Every write is atomic (temp file + rename) with owner-only permissions. */
export class SourceBindingStore {
  constructor(private readonly dir: string) {}

  private root(): string {
    const root = join(this.dir, 'source-bindings');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return root;
  }

  path(keyHash: string): string {
    if (!KEY_HASH_RE.test(keyHash)) throw new BridgeError(ErrorCodes.internal_error, 'invalid source key hash');
    return join(this.root(), `${keyHash}.json`);
  }

  read(keyHash: string): SourceBinding | undefined {
    let text: string;
    try {
      text = readFileSync(this.path(keyHash), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new BridgeError(ErrorCodes.state_corrupt, `cannot read source binding: ${(error as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new BridgeError(ErrorCodes.state_corrupt, `source binding is not valid JSON: ${(error as Error).message}`);
    }
    const binding = validateBinding(parsed);
    if (binding.keyHash !== keyHash) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'source binding file does not match its key');
    }
    return binding;
  }

  write(binding: SourceBinding): void {
    const target = this.path(binding.keyHash);
    const temp = `${target}.${process.pid}.tmp`;
    const payload = `${JSON.stringify({ ...binding, updatedAt: new Date().toISOString() }, null, 2)}\n`;
    writeFileSync(temp, payload, { mode: 0o600 });
    renameSync(temp, target);
  }

  /** The verified source binding that maps an Orca chat UUID back to its
   * source kind, or undefined when the chat has no bridge-owned binding. */
  findByChatId(chatId: string): SourceBinding | undefined {
    const wanted = chatId.replace(/^chat:/, '').replace(/^orca_session_id:/, '').toLowerCase();
    const root = join(this.dir, 'source-bindings');
    let names: string[];
    try {
      names = readdirSync(root).filter((name) => name.endsWith('.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new BridgeError(ErrorCodes.state_corrupt, `cannot list source bindings: ${(error as Error).message}`);
    }
    const matches: SourceBinding[] = [];
    for (const name of names) {
      const binding = this.read(name.slice(0, -'.json'.length));
      if (binding && binding.chatId.toLowerCase() === wanted) matches.push(binding);
    }
    if (matches.length > 1) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'multiple source bindings map the same Orca chat');
    }
    return matches[0];
  }

  remove(keyHash: string): void {
    rmSync(this.path(keyHash), { force: true });
  }
}
