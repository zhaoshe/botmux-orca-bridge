import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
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
  /** Structured error payload from the CLI envelope, when present. */
  errorData?: Record<string, unknown>;
}

export interface OrcaRunOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Test-only correlation label for a dispatch trace. */
  traceRole?: string;
  /** Additional child environment, used by isolated fake-protocol tests. */
  env?: Record<string, string>;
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

  async run(args: string[], options?: OrcaRunOptions): Promise<OrcaJsonResult> {
    const fullArgs = args.includes('--json') ? [...args] : [...args, '--json'];
    const timeoutMs = options?.timeoutMs ?? this.options.timeoutMs;
    this.options.logger.debug('orca cli start', { args: redact(fullArgs) });
    return new Promise<OrcaJsonResult>((resolve, reject) => {
      const env = { ...(this.options.env ?? process.env), ...(options?.env ?? {}) };
      // The child environment is authoritative for the test-only dispatch log.
      const dispatchLog = env.ORCA_BRIDGE_DISPATCH_LOG;
      // The wrapper writes its own start/end records. Pass the test-only trace
      // role through so a wrapper record that lands before the parent spawn
      // record cannot be misclassified as an unlabelled agent-read poll.
      if (dispatchLog) {
        if (options?.traceRole) env.ORCA_BRIDGE_DISPATCH_ROLE = options.traceRole;
        else delete env.ORCA_BRIDGE_DISPATCH_ROLE;
      }
      const child = spawn(this.options.bin, fullArgs, {
        cwd: options?.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      recordDispatchSpawn(child.pid ?? -1, fullArgs, options?.traceRole, dispatchLog);
      const onAbort = () => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      };
      if (options?.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
      }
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
        options?.signal?.removeEventListener('abort', onAbort);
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
        const errorData = !ok && isRecord(envelope.error) && isRecord(envelope.error.data) ? envelope.error.data : undefined;
        this.options.logger.debug('orca cli done', { args: redact(fullArgs), exitCode, ok });
        resolve({
          exitCode: exitCode ?? (ok ? 0 : 1),
          ok,
          result: envelope.result,
          errorText,
          stderr: clip(stderr),
          transportFailure: false,
          ...(errorData ? { errorData } : {}),
        });
      });
    });
  }
}

function recordDispatchSpawn(pid: number, args: string[], traceRole?: string, logPath = process.env.ORCA_BRIDGE_DISPATCH_LOG): void {
  if (!logPath) return;
  const role = traceRole ?? roleForArgs(args);
  try {
    appendFileSync(logPath, `${JSON.stringify({ pid, phase: 'spawn', role, at: Date.now() })}\n`);
  } catch {
    // Tracing must never change CLI execution.
  }
}

function roleForArgs(args: string[]): string {
  if (args[0] === 'agent' && args[1] === 'read') return 'agent-read';
  if (args[0] === 'orchestration' && args[1] === 'check') return 'orch-check';
  if (args[0] === 'orchestration' && args[1] === 'inbox') return 'orch-inbox';
  if (args[0] === 'orchestration' && args[1] === 'task-list') return 'orch-task-list';
  if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') return 'item-show';
  return 'other';
}

function describeError(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : undefined;
    const message = typeof record.message === 'string' ? record.message : undefined;
    // The recovery command carries the exact retry flag, so keep it in the
    // text the provider parses for --retry-launch / --retry-request.
    const data = record.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : undefined;
    const recovery = Array.isArray(data?.recoveryCommand) ? (data.recoveryCommand as unknown[]).filter((item): item is string => typeof item === 'string').join(' ') : undefined;
    const base = message ? (code ? `${code}: ${message}` : message) : code;
    if (base && recovery) return `${base}; recovery: ${recovery}`;
    if (base) return base;
    if (code) return code;
  }
  return JSON.stringify(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keep prompts out of the debug log; only flag names and lengths remain. */
function redact(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (i > 0 && (args[i - 1] === '--prompt' || args[i - 1] === '--text' || args[i - 1] === '--body')) {
      out.push(`<${arg.length} chars>`);
    } else {
      out.push(arg);
    }
  }
  return out;
}
