import type { FailureStatus } from './protocol/types.js';

/** Structured failure codes. Every code is lowercase and host-safe. */
export const ErrorCodes = {
  invalid_command: 'invalid_command',
  unknown_command: 'unknown_command',
  not_ready: 'not_ready',
  busy: 'busy',
  no_active_turn: 'no_active_turn',
  close_control: 'close_control',
  state_mismatch: 'state_mismatch',
  state_corrupt: 'state_corrupt',
  session_conflict: 'session_conflict',
  config_invalid: 'config_invalid',
  repo_resolve_failed: 'repo_resolve_failed',
  worktree_create_failed: 'worktree_create_failed',
  agent_launch_failed: 'agent_launch_failed',
  remote_gone: 'remote_gone',
  reconcile_failed: 'reconcile_failed',
  send_failed: 'send_failed',
  turn_timeout: 'turn_timeout',
  turn_shared: 'turn_shared',
  turn_unproven: 'turn_unproven',
  turn_fenced: 'turn_fenced',
  turn_refused: 'turn_refused',
  no_reply: 'no_reply',
  read_failed: 'read_failed',
  cancel_unsupported: 'cancel_unsupported',
  cancel_unproven: 'cancel_unproven',
  cancelled: 'cancelled',
  orca_cli_failed: 'orca_cli_failed',
  source_unresolved: 'source_unresolved',
  source_mismatch: 'source_mismatch',
  handoff_failed: 'handoff_failed',
  handoff_unavailable: 'handoff_unavailable',
  handoff_blocked: 'handoff_blocked',
  internal_error: 'internal_error',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export class BridgeError extends Error {
  readonly code: ErrorCode;
  readonly failureStatus: FailureStatus;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options?: { status?: FailureStatus; retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'BridgeError';
    this.code = code;
    this.failureStatus = options?.status ?? 'failed';
    this.retryable = options?.retryable ?? false;
  }
}
