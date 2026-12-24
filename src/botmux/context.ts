import { spawn } from 'node:child_process';
import { BridgeError, ErrorCodes } from '../errors.js';
import type { Logger } from '../log.js';

export interface InteractionContextRequest {
  larkAppId: string;
  sessionId: string;
  actorOpenId?: string;
}

/** Public botmux host observation used to classify a request's source. */
export interface SourceContextClient {
  /** Resolves to the JSON body printed by `botmux interaction-context`. */
  interactionContext(input: InteractionContextRequest): Promise<unknown>;
}

export interface BotmuxContextOptions {
  bin: string;
  timeoutMs: number;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}

const MAX_OUTPUT_BYTES = 256 * 1024;

function clip(text: string, max = 400): string {
  return text.length > max ? `${text.slice(0, max)}...[clipped]` : text;
}

/** Runs the documented `botmux interaction-context` CLI (trusted host IPC).
 * The CLI prints one JSON body on stdout even for a non-zero exit, so the body
 * is parsed regardless of exit code; only a missing or non-JSON answer is a
 * transport failure. */
export class BotmuxContextClient implements SourceContextClient {
  constructor(private readonly options: BotmuxContextOptions) {}

  async interactionContext(input: InteractionContextRequest): Promise<unknown> {
    const args = [
      'interaction-context',
      '--bot', input.larkAppId,
      '--session', input.sessionId,
      ...(input.actorOpenId ? ['--actor', input.actorOpenId] : []),
    ];
    this.options.logger.debug('botmux interaction-context start', { bin: this.options.bin, session: input.sessionId });
    const timeoutMs = Math.max(1000, this.options.timeoutMs);
    const result = await new Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; spawnError?: string }>((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      const child = spawn(this.options.bin, args, {
        env: { ...(this.options.env ?? process.env) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const finish = (exitCode: number | null, spawnError?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode, timedOut, ...(spawnError ? { spawnError } : {}) });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      }, timeoutMs);
      timer.unref();
      child.stdout.on('data', (chunk: Buffer) => {
        if (Buffer.byteLength(stdout) + chunk.length <= MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (Buffer.byteLength(stderr) + chunk.length <= MAX_OUTPUT_BYTES) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => finish(null, error.message));
      child.on('close', (exitCode) => finish(exitCode));
    });
    if (result.spawnError) {
      throw new BridgeError(ErrorCodes.source_unresolved,
        `botmux interaction-context is unavailable: failed to start ${this.options.bin}: ${result.spawnError}`);
    }
    if (result.timedOut) {
      throw new BridgeError(ErrorCodes.source_unresolved,
        `botmux interaction-context is unavailable: timed out after ${timeoutMs} ms`);
    }
    const text = result.stdout.trim();
    let parsed: unknown;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
      throw new BridgeError(ErrorCodes.source_unresolved,
        `botmux interaction-context is unavailable: exit ${result.exitCode ?? 'null'} without a JSON body; stderr: ${clip(result.stderr) || '(empty)'} stdout: ${clip(text)}`);
    }
    this.options.logger.debug('botmux interaction-context done', { session: input.sessionId, exitCode: result.exitCode });
    return parsed;
  }
}
