import type { SourceHandoffState } from './store.js';

/**
 * One coherent view of a source handoff's delivery state. Every recovery
 * decision (ingress guard, same-turn retry, inbox reconciliation, restart)
 * derives from this classification instead of scattered phase predicates.
 */
export type HandoffDelivery =
  | 'none'
  | 'prepared'
  | 'send-uncertain'
  | 'delivered-waiting'
  | 'unresolved';

export interface HandoffClassification {
  delivery: HandoffDelivery;
  /** A saved --retry-request token permits exact-once replay of the send. */
  replayable: boolean;
  /** The handoff is not positively settled, so another turn may not replace it. */
  blocksOtherTurn: boolean;
}

export function classifyHandoff(handoff: SourceHandoffState | undefined): HandoffClassification {
  if (!handoff) return { delivery: 'none', replayable: false, blocksOtherTurn: false };
  switch (handoff.phase) {
    case 'prepared':
      // Recorded before the send attempt; nothing reached the owner yet, but
      // the original request identity still owns the coordination entry.
      return { delivery: 'prepared', replayable: false, blocksOtherTurn: true };
    case 'waiting':
      // A receipt message id proves delivery; the owner result is still pending.
      return handoff.messageId
        ? { delivery: 'delivered-waiting', replayable: false, blocksOtherTurn: true }
        : { delivery: 'send-uncertain', replayable: false, blocksOtherTurn: true };
    case 'unresolved':
      return { delivery: 'unresolved', replayable: false, blocksOtherTurn: true };
    case 'sending':
    default:
      // The send outcome is unknown. A retry token lets the original turn replay
      // exactly once; a different turn still may not overwrite the evidence.
      return { delivery: 'send-uncertain', replayable: Boolean(handoff.retryRequestId), blocksOtherTurn: true };
  }
}

/** Human-readable phase for diagnostics and failure messages. */
export function handoffDeliveryLabel(handoff: SourceHandoffState | undefined): string {
  const classification = classifyHandoff(handoff);
  switch (classification.delivery) {
    case 'prepared': return 'prepared (send not attempted)';
    case 'send-uncertain':
      return classification.replayable ? 'sending with a saved retry id' : 'sending without a retry id';
    case 'delivered-waiting': return 'delivered and waiting for the owner reply';
    case 'unresolved': return 'unresolved';
    default: return 'none';
  }
}
