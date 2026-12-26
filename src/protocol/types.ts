/**
 * Wire types for botmux.remote-runner v1.
 *
 * Shape source: the public botmux protocol document and its published
 * TypeScript protocol file. Only the subset this provider implements is
 * modelled; every other command is rejected as unknown.
 */

export const PROTOCOL = 'botmux.remote-runner' as const;
export const PROTOCOL_VERSION = 1 as const;
export const PROVIDER = 'orca' as const;

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_STATE_BYTES = 64 * 1024;

/** Fixed grid for the bot-chat read-only transcript follower. */
export const TERMINAL_SCREEN_COLS = 120;
export const TERMINAL_SCREEN_ROWS = 40;

/** Capabilities this provider can honestly advertise. */
export const BASE_CAPABILITIES = [
  'start',
  'resume',
  'turn',
  'cancel',
  'detach',
  'reattach',
  'status',
] as const;

export type BaseCapability = (typeof BASE_CAPABILITIES)[number];

/** Optional provider capability for durable host acknowledgement of finals. */
export const FINAL_ACK_CAPABILITY = 'final_ack' as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Provider-neutral state that botmux persists on our behalf. */
export interface BackendState {
  version: 1;
  provider: typeof PROVIDER;
  generation: number;
  remoteSessionId?: string;
  agentThreadId?: string;
  providerState?: JsonObject;
}

export interface RecoveredTurn {
  turnId: string;
  generation: number;
}

/** A final retained until the host confirms durable handoff (`final_ack`). */
export interface PendingFinal {
  turnId: string;
  content: string;
}

interface CommandBase {
  protocol: typeof PROTOCOL;
  version: typeof PROTOCOL_VERSION;
  requestId: string;
}

export interface HelloCommand extends CommandBase {
  type: 'hello';
  sessionId: string;
  requiredCapabilities: string[];
  optionalCapabilities?: string[];
}

export interface StartCommand extends CommandBase {
  type: 'start';
  sessionId: string;
  cwd: string;
  model?: string;
  modelBackendVariant?: 'standard' | 'max';
  reasoningEffort?: string;
}

export type ResumeMode = 'reattach' | 'rebuild' | 'close-control' | 'orphan-reconcile';

/** Host-attested caller metadata from botmux. The bridge only uses the
 * non-secret identity fields to prefix a bot-chat message; it never stores
 * this object in state or logs. */
export interface TrustedCaller {
  requestUserOpenId?: string;
  requestUserUnionId?: string;
  requestLarkAppId?: string;
  senderType?: 'user' | 'bot';
  botOwner?: {
    openId?: string;
  };
}

export interface ResumeCommand extends CommandBase {
  type: 'resume';
  sessionId: string;
  cwd: string;
  state: BackendState;
  resumeMode?: ResumeMode;
  model?: string;
  modelBackendVariant?: 'standard' | 'max';
  reasoningEffort?: string;
}

export interface FinalAckCommand extends CommandBase {
  type: 'final_ack';
  turnId: string;
}

export interface TurnCommand extends CommandBase {
  type: 'turn';
  turnId: string;
  content: string;
  dispatchAttempt?: number;
  trustedCaller?: TrustedCaller;
}

export interface CancelCommand extends CommandBase {
  type: 'cancel';
}

export interface DetachCommand extends CommandBase {
  type: 'detach';
}

export interface ReattachCommand extends CommandBase {
  type: 'reattach';
}

export interface StatusCommand extends CommandBase {
  type: 'status';
}

export type Command =
  | HelloCommand
  | StartCommand
  | ResumeCommand
  | FinalAckCommand
  | TurnCommand
  | CancelCommand
  | DetachCommand
  | ReattachCommand
  | StatusCommand;

export type CommandType = Command['type'];

interface EventBase {
  protocol: typeof PROTOCOL;
  version: typeof PROTOCOL_VERSION;
}

export interface HelloEvent extends EventBase {
  type: 'hello';
  requestId: string;
  provider: typeof PROVIDER;
  capabilities: string[];
}

export interface ReadyEvent extends EventBase {
  type: 'ready';
  requestId: string;
  state: BackendState;
  recoveredTurn?: RecoveredTurn;
  pendingFinals?: PendingFinal[];
}

export interface ProgressEvent extends EventBase {
  type: 'progress';
  turnId: string;
  content: string;
}

export const TURN_ACTIVITY_KINDS = [
  'lark_im', 'lark_docs', 'lark_calendar', 'lark_contact', 'lark',
  'send_message', 'botmux', 'git', 'http', 'test', 'python', 'node', 'build',
  'process', 'file_ops', 'search', 'read', 'wait', 'command', 'wait_command',
  'edit_file', 'plan', 'view_image', 'web_search', 'mcp_tool', 'tool',
] as const;
export type TurnActivityKind = (typeof TURN_ACTIVITY_KINDS)[number];

export interface TurnActivityEvent extends EventBase {
  type: 'turn_activity';
  turnId: string;
  kind: TurnActivityKind;
}

/** Provider-authored public summaries and tool metadata, never private reasoning. */
export type TurnCotEntry =
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool_call'; id: string; name: string }
  | { kind: 'tool_result'; id: string };

export interface TurnCotEvent extends EventBase {
  type: 'turn_cot';
  turnId: string;
  dispatchAttempt?: number;
  entries: readonly TurnCotEntry[];
}

export interface FinalEvent extends EventBase {
  type: 'final';
  turnId: string;
  content: string;
  state?: BackendState;
}

export type FailureStatus = 'failed' | 'ambiguous' | 'cancelled';

export interface FailureEvent extends EventBase {
  type: 'failure';
  requestId?: string;
  turnId?: string;
  code: string;
  message: string;
  status: FailureStatus;
  retryable: boolean;
}

/** Full-viewport snapshot relayed to the botmux Web Terminal. Botmux treats
 * it as an authoritative replacement, not incremental PTY output. */
export interface TerminalScreenEvent extends EventBase {
  type: 'terminal_screen';
  generation: number;
  sequence: number;
  cols: number;
  rows: number;
  snapshot: string;
}

export type RunnerStatus = 'starting' | 'ready' | 'busy' | 'closed' | 'detached' | 'error';

export interface StatusEvent extends EventBase {
  type: 'status';
  requestId: string;
  status: RunnerStatus;
  state?: BackendState;
}

export type Event =
  | HelloEvent
  | ReadyEvent
  | ProgressEvent
  | TurnActivityEvent
  | TurnCotEvent
  | FinalEvent
  | FailureEvent
  | TerminalScreenEvent
  | StatusEvent;
