import {
  BASE_CAPABILITIES,
  MAX_LINE_BYTES,
  MAX_STATE_BYTES,
  PROTOCOL,
  PROTOCOL_VERSION,
  PROVIDER,
  type BackendState,
  type Command,
  type Event,
  type FailureEvent,
  type FailureStatus,
  type FinalEvent,
  type HelloEvent,
  type PendingFinal,
  type ProgressEvent,
  type ReadyEvent,
  type StatusEvent,
  type TerminalScreenEvent,
  type TurnActivityEvent,
  type TurnActivityKind,
  type TurnCotEntry,
  type TurnCotEvent,
  type TrustedCaller,
  type JsonObject,
  type JsonValue,
} from './types.js';

// These mirror the published botmux validators so a line we accept is a line
// the host would also accept, and vice versa.
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const ERROR_CODE_RE = /^[a-z][a-z0-9._-]{0,127}$/;
const CAPABILITY_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const RESUME_MODES = new Set(['reattach', 'rebuild', 'close-control', 'orphan-reconcile']);

export type ParseResult =
  | { ok: true; command: Command }
  | { ok: false; code: 'invalid_command' | 'unknown_command' | 'line_too_large'; message: string; requestId?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function validJson(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => validJson(item, depth + 1));
  if (isRecord(value)) return Object.values(value).every((item) => validJson(item, depth + 1));
  return false;
}

/** Validate a backend state the same way the host does; returns undefined when invalid. */
export function normalizeBackendState(value: unknown): BackendState | undefined {
  if (!isRecord(value) || value.version !== PROTOCOL_VERSION) return undefined;
  if (value.provider !== PROVIDER) return undefined;
  if (typeof value.provider !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(value.provider)) return undefined;
  if (!Number.isSafeInteger(value.generation) || Number(value.generation) < 0) return undefined;
  const remoteSessionId = value.remoteSessionId === undefined ? undefined : nonEmptyString(value.remoteSessionId, 256);
  const agentThreadId = value.agentThreadId === undefined ? undefined : nonEmptyString(value.agentThreadId, 256);
  if (remoteSessionId === null || agentThreadId === null) return undefined;
  if (remoteSessionId !== undefined && !ID_RE.test(remoteSessionId)) return undefined;
  if (agentThreadId !== undefined && !ID_RE.test(agentThreadId)) return undefined;

  let providerState: JsonObject | undefined;
  if (value.providerState !== undefined) {
    if (!isRecord(value.providerState) || !validJson(value.providerState)) return undefined;
    if (Buffer.byteLength(JSON.stringify(value.providerState), 'utf8') > MAX_STATE_BYTES) return undefined;
    providerState = value.providerState as JsonObject;
  }

  const state: BackendState = {
    version: PROTOCOL_VERSION,
    provider: PROVIDER,
    generation: Number(value.generation),
  };
  if (remoteSessionId !== undefined) state.remoteSessionId = remoteSessionId;
  if (agentThreadId !== undefined) state.agentThreadId = agentThreadId;
  if (providerState !== undefined) state.providerState = providerState;
  return state;
}

/** Validate a terminal_screen event the same way the host does; returns undefined when invalid. */
export function normalizeTerminalScreenEvent(value: unknown): TerminalScreenEvent | undefined {
  if (!isRecord(value)) return undefined;
  if (value.protocol !== PROTOCOL || value.version !== PROTOCOL_VERSION || value.type !== 'terminal_screen') return undefined;
  if (!Number.isSafeInteger(value.generation) || Number(value.generation) < 0) return undefined;
  if (!Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0) return undefined;
  if (!Number.isSafeInteger(value.cols) || Number(value.cols) < 1 || Number(value.cols) > 1000) return undefined;
  if (!Number.isSafeInteger(value.rows) || Number(value.rows) < 1 || Number(value.rows) > 1000) return undefined;
  if (typeof value.snapshot !== 'string' || Buffer.byteLength(value.snapshot, 'utf8') > MAX_LINE_BYTES) return undefined;
  return {
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'terminal_screen',
    generation: Number(value.generation),
    sequence: Number(value.sequence),
    cols: Number(value.cols),
    rows: Number(value.rows),
    snapshot: value.snapshot,
  };
}

function base(raw: Record<string, unknown>): { requestId: string } | undefined {
  if (raw.protocol !== PROTOCOL || raw.version !== PROTOCOL_VERSION) return undefined;
  const requestId = nonEmptyString(raw.requestId, 128);
  if (!requestId || !REQUEST_ID_RE.test(requestId)) return undefined;
  return { requestId };
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !CAPABILITY_RE.test(item)) return undefined;
    out.push(item);
  }
  return out;
}

function optionalStringField(raw: Record<string, unknown>, key: string): string | undefined | null {
  if (raw[key] === undefined) return undefined;
  return nonEmptyString(raw[key], 256) ?? null;
}

function parseTrustedCaller(value: unknown): TrustedCaller | undefined {
  if (!isRecord(value)) return undefined;
  const requestUserOpenId = optionalStringField(value, 'requestUserOpenId');
  const requestUserUnionId = optionalStringField(value, 'requestUserUnionId');
  const requestLarkAppId = optionalStringField(value, 'requestLarkAppId');
  if (requestUserOpenId === null || requestUserUnionId === null || requestLarkAppId === null) return undefined;
  let senderType: TrustedCaller['senderType'];
  if (value.senderType !== undefined) {
    if (value.senderType !== 'user' && value.senderType !== 'bot') return undefined;
    senderType = value.senderType;
  }
  let botOwner: TrustedCaller['botOwner'];
  if (value.botOwner !== undefined) {
    if (!isRecord(value.botOwner)) return undefined;
    const openId = optionalStringField(value.botOwner, 'openId');
    if (openId === null) return undefined;
    botOwner = { ...(openId !== undefined ? { openId } : {}) };
  }
  return {
    ...(requestUserOpenId !== undefined ? { requestUserOpenId } : {}),
    ...(requestUserUnionId !== undefined ? { requestUserUnionId } : {}),
    ...(requestLarkAppId !== undefined ? { requestLarkAppId } : {}),
    ...(senderType !== undefined ? { senderType } : {}),
    ...(botOwner !== undefined ? { botOwner } : {}),
  };
}

export function parseCommandLine(line: string): ParseResult {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    return { ok: false, code: 'line_too_large', message: 'command line exceeds 4 MiB' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { ok: false, code: 'invalid_command', message: 'line is not valid JSON' };
  }
  if (!isRecord(raw)) return { ok: false, code: 'invalid_command', message: 'command must be a JSON object' };

  const requestId = typeof raw.requestId === 'string' && REQUEST_ID_RE.test(raw.requestId) ? raw.requestId : undefined;
  const head = base(raw);
  if (!head) {
    return {
      ok: false,
      code: 'invalid_command',
      message: 'missing or invalid protocol, version or requestId',
      ...(requestId ? { requestId } : {}),
    };
  }
  if (typeof raw.type !== 'string') {
    return { ok: false, code: 'invalid_command', message: 'missing type', requestId: head.requestId };
  }

  switch (raw.type) {
    case 'hello': {
      const sessionId = nonEmptyString(raw.sessionId, 256);
      const requiredCapabilities = stringArray(raw.requiredCapabilities);
      if (!sessionId || !requiredCapabilities) {
        return { ok: false, code: 'invalid_command', message: 'hello needs sessionId and requiredCapabilities', requestId: head.requestId };
      }
      const optionalCapabilities = raw.optionalCapabilities === undefined ? undefined : stringArray(raw.optionalCapabilities);
      if (raw.optionalCapabilities !== undefined && !optionalCapabilities) {
        return { ok: false, code: 'invalid_command', message: 'optionalCapabilities must be strings', requestId: head.requestId };
      }
      return {
        ok: true,
        command: {
          protocol: PROTOCOL,
          version: PROTOCOL_VERSION,
          type: 'hello',
          requestId: head.requestId,
          sessionId,
          requiredCapabilities,
          ...(optionalCapabilities ? { optionalCapabilities } : {}),
        },
      };
    }
    case 'start': {
      const sessionId = nonEmptyString(raw.sessionId, 256);
      const cwd = nonEmptyString(raw.cwd, 4096);
      if (!sessionId || !cwd) {
        return { ok: false, code: 'invalid_command', message: 'start needs sessionId and cwd', requestId: head.requestId };
      }
      if (raw.modelBackendVariant !== undefined && raw.modelBackendVariant !== 'standard' && raw.modelBackendVariant !== 'max') {
        return { ok: false, code: 'invalid_command', message: 'modelBackendVariant must be standard or max', requestId: head.requestId };
      }
      return {
        ok: true,
        command: {
          protocol: PROTOCOL,
          version: PROTOCOL_VERSION,
          type: 'start',
          requestId: head.requestId,
          sessionId,
          cwd,
          ...(nonEmptyString(raw.model, 256) ? { model: raw.model as string } : {}),
          ...(raw.modelBackendVariant === 'standard' || raw.modelBackendVariant === 'max' ? { modelBackendVariant: raw.modelBackendVariant } : {}),
          ...(nonEmptyString(raw.reasoningEffort, 32) ? { reasoningEffort: raw.reasoningEffort as string } : {}),
        },
      };
    }
    case 'resume': {
      const sessionId = nonEmptyString(raw.sessionId, 256);
      const cwd = nonEmptyString(raw.cwd, 4096);
      const state = normalizeBackendState(raw.state);
      if (!sessionId || !cwd || !state) {
        return { ok: false, code: 'invalid_command', message: 'resume needs sessionId, cwd and a valid state', requestId: head.requestId };
      }
      if (raw.resumeMode !== undefined && (typeof raw.resumeMode !== 'string' || !RESUME_MODES.has(raw.resumeMode))) {
        return { ok: false, code: 'invalid_command', message: 'unsupported resumeMode', requestId: head.requestId };
      }
      return {
        ok: true,
        command: {
          protocol: PROTOCOL,
          version: PROTOCOL_VERSION,
          type: 'resume',
          requestId: head.requestId,
          sessionId,
          cwd,
          state,
          ...(typeof raw.resumeMode === 'string' ? { resumeMode: raw.resumeMode as ResumeMode } : {}),
          ...(nonEmptyString(raw.model, 256) ? { model: raw.model as string } : {}),
          ...(raw.modelBackendVariant === 'standard' || raw.modelBackendVariant === 'max' ? { modelBackendVariant: raw.modelBackendVariant } : {}),
          ...(nonEmptyString(raw.reasoningEffort, 32) ? { reasoningEffort: raw.reasoningEffort as string } : {}),
        },
      };
    }
    case 'turn': {
      const turnId = nonEmptyString(raw.turnId, 256);
      if (!turnId || !ID_RE.test(turnId) || typeof raw.content !== 'string') {
        return { ok: false, code: 'invalid_command', message: 'turn needs turnId and content', requestId: head.requestId };
      }
      const trustedCaller = raw.trustedCaller === undefined ? undefined : parseTrustedCaller(raw.trustedCaller);
      if (raw.trustedCaller !== undefined && !trustedCaller) {
        return { ok: false, code: 'invalid_command', message: 'turn trustedCaller is invalid', requestId: head.requestId };
      }
      return {
        ok: true,
        command: {
          protocol: PROTOCOL,
          version: PROTOCOL_VERSION,
          type: 'turn',
          requestId: head.requestId,
          turnId,
          content: raw.content,
          ...(Number.isSafeInteger(raw.dispatchAttempt) ? { dispatchAttempt: Number(raw.dispatchAttempt) } : {}),
          ...(trustedCaller ? { trustedCaller } : {}),
        },
      };
    }
    case 'final_ack': {
      const turnId = nonEmptyString(raw.turnId, 256);
      if (!turnId || !ID_RE.test(turnId)) {
        return { ok: false, code: 'invalid_command', message: 'final_ack needs a valid turnId', requestId: head.requestId };
      }
      return {
        ok: true,
        command: { protocol: PROTOCOL, version: PROTOCOL_VERSION, type: 'final_ack', requestId: head.requestId, turnId },
      };
    }
    case 'cancel':
    case 'detach':
    case 'reattach':
    case 'status':
      return {
        ok: true,
        command: { protocol: PROTOCOL, version: PROTOCOL_VERSION, type: raw.type, requestId: head.requestId } as Command,
      };
    default:
      return { ok: false, code: 'unknown_command', message: `unsupported command type: ${raw.type}`, requestId: head.requestId };
  }
}

type ResumeMode = NonNullable<Command extends { resumeMode?: infer M } ? M : never>;

export function encodeEvent(event: Record<string, JsonValue>): string {
  return `${JSON.stringify(event)}\n`;
}

export function helloEvent(requestId: string, capabilities: readonly string[]): HelloEvent {
  return {
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'hello',
    requestId,
    provider: PROVIDER,
    capabilities: [...capabilities],
  };
}

export function readyEvent(
  requestId: string,
  state: BackendState,
  recoveredTurn?: { turnId: string; generation: number },
  pendingFinals?: readonly PendingFinal[],
): ReadyEvent {
  return {
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'ready',
    requestId,
    state,
    ...(recoveredTurn ? { recoveredTurn } : {}),
    ...(pendingFinals && pendingFinals.length > 0
      ? { pendingFinals: pendingFinals.map((final) => ({ turnId: final.turnId, content: final.content })) }
      : {}),
  };
}

export function statusEvent(requestId: string, status: StatusEvent['status'], state?: BackendState): StatusEvent {
  return {
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'status',
    requestId,
    status,
    ...(state ? { state } : {}),
  };
}

export function progressEvent(turnId: string, content: string): ProgressEvent {
  return { protocol: PROTOCOL, version: PROTOCOL_VERSION, type: 'progress', turnId, content };
}

export function turnActivityEvent(turnId: string, kind: TurnActivityKind): TurnActivityEvent {
  return { protocol: PROTOCOL, version: PROTOCOL_VERSION, type: 'turn_activity', turnId, kind };
}

export function turnCotEvent(turnId: string, entries: readonly TurnCotEntry[], dispatchAttempt?: number): TurnCotEvent {
  return {
    protocol: PROTOCOL, version: PROTOCOL_VERSION, type: 'turn_cot', turnId, entries,
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
  };
}

export function finalEvent(turnId: string, content: string, state?: BackendState): FinalEvent {
  return {
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'final',
    turnId,
    content,
    ...(state ? { state } : {}),
  };
}

export function terminalScreenEvent(input: {
  generation: number;
  sequence: number;
  cols: number;
  rows: number;
  snapshot: string;
}): TerminalScreenEvent {
  const event = normalizeTerminalScreenEvent({
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'terminal_screen',
    generation: input.generation,
    sequence: input.sequence,
    cols: input.cols,
    rows: input.rows,
    snapshot: input.snapshot,
  });
  if (!event) throw new Error('invalid terminal_screen event');
  return event;
}

export function failureEvent(input: {
  requestId?: string;
  turnId?: string;
  code: string;
  message: string;
  status: FailureStatus;
  retryable: boolean;
}): FailureEvent {
  if (!ERROR_CODE_RE.test(input.code)) throw new Error(`invalid error code: ${input.code}`);
  return {
    protocol: PROTOCOL,
    version: PROTOCOL_VERSION,
    type: 'failure',
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    code: input.code,
    message: input.message,
    status: input.status,
    retryable: input.retryable,
  };
}

export function capabilitiesFor(surface: 'chat' | 'terminal', target: 'agent' | 'bot-chat' = 'agent'): string[] {
  if (target === 'bot-chat') {
    // The bot-chat target publishes a read-only transcript for the botmux Web
    // Terminal; it never accepts terminal input or resize.
    return [...BASE_CAPABILITIES, 'terminal_screen', 'turn_activity', 'turn_cot'];
  }
  return BASE_CAPABILITIES.filter((capability) => capability !== 'cancel' || surface === 'terminal');
}
