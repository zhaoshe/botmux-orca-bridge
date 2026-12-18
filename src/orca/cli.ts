import { spawn } from 'node:child_process';
import { BridgeError, ErrorCodes } from '../errors.js';
import type { Logger } from '../log.js';

export interface OrcaJsonResult {
  exitCode: number;
  ok: boolean;
  result: unknown;
  errorText: string;
  stderr: string;
  /** True when the CLI produced no JSON envelope, so its outcome is unknown. */
  transportFailure: boolean;
}

export interface OrcaCliOptions {
  bin: string;
  timeoutMs: number;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

function clip(text: string, max = 2000): string {
  return text.length > max ? `${text.slice(0, max)}...[clipped]` : text;
}

/**
 * Run one Orca CLI command with --json and return its parsed envelope.
 * Non-zero exits are returned, not thrown, so callers can branch on the
 * documented exit codes (for example `agent wait` exits 2 on timeout).
 */
export class OrcaCli {
  constructor(private readonly options: OrcaCliOptions) {}

  async run(args: string[], options?: { cwd?: string; timeoutMs?: number }): Promise<OrcaJsonResult> {
    const fullArgs = args.includes('--json') ? [...args] : [...args, '--json'];
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs;
    this.options.logger.debug('orca cli start', { args: redact(fullArgs) });
    return new Promise<OrcaJsonResult>((resolve, reject) => {
      const child = spawn(this.options.bin, fullArgs, {
        cwd: options?.cwd,
        env: { ...(this.options.env ?? process.env) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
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
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new BridgeError(ErrorCodes.orca_cli_failed, `failed to start ${this.options.bin}: ${error.message}`, { cause: error }));
      });
      child.on('close', (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const text = stdout.trim();
        let parsed: unknown = undefined;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
        }
        if (parsed === undefined) {
          const detail = killed
            ? `timed out after ${timeoutMs} ms`
            : `exit ${exitCode ?? 'null'} without JSON output; stderr: ${clip(stderr) || '(empty)'} stdout: ${clip(text)}`;
          this.options.logger.warn('orca cli produced no JSON', { args: redact(fullArgs), detail });
          resolve({ exitCode: exitCode ?? -1, ok: false, result: undefined, errorText: detail, stderr: clip(stderr), transportFailure: true });
          return;
        }
        const envelope = parsed as Record<string, unknown>;
        const ok = envelope.ok === true;
        const errorText = describeError(envelope.error) ?? (ok ? '' : clip(stderr) || 'orca reported ok=false');
        this.options.logger.debug('orca cli done', { args: redact(fullArgs), exitCode, ok });
        resolve({
          exitCode: exitCode ?? (ok ? 0 : 1),
          ok,
          result: envelope.result,
          errorText,
          stderr: clip(stderr),
          transportFailure: false,
        });
      });
    });
  }
}

function describeError(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : undefined;
    const message = typeof record.message === 'string' ? record.message : undefined;
    if (message) return code ? `${code}: ${message}` : message;
    if (code) return code;
  }
  return JSON.stringify(error);
}

/** Keep prompts out of the debug log; only flag names and lengths remain. */
function redact(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (i > 0 && (args[i - 1] === '--prompt' || args[i - 1] === '--text')) {
      out.push(`<${arg.length} chars>`);
    } else {
      out.push(arg);
    }
  }
  return out;
}
