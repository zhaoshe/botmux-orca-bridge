import { orderBotChatMessages, type BotChatTurnProtocol } from './bot-chat-protocol.js';
import { normalizeChatId, type OrchestrationMail } from './orca/adapter.js';

export const COORDINATOR_PROGRESS_SCHEMA = 'botmux-orca-bridge.coordinator-progress.v1';
export const COORDINATOR_PROGRESS_LIMIT = 32;
const PROGRESS_SUBJECT = 'botmux coordinator progress';
const MAX_BYTES = 2048;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatCoordinatorProgress(protocol: BotChatTurnProtocol): string {
  const payload = JSON.stringify({
    schema: COORDINATOR_PROGRESS_SCHEMA, kind: 'progress', chatId: protocol.chatId,
    turnId: protocol.turnId, generation: protocol.generation, requestTag: protocol.requestTag,
  });
  return [
    `<botmux_coordinator_progress schema="${COORDINATOR_PROGRESS_SCHEMA}">`,
    JSON.stringify(protocol),
    'While doing work that takes time, send short public progress for this question only. Send a milestone when you start substantial work and when its state changes; do not delay a short answer to send updates.',
    'Set QUESTION_ID to the original incoming question ID shown by Orca (the ID used for native reply), not a worker/callback message. Use your current chat identity, never another chat or owner identity.',
    `  "\${ORCA_CLI_COMMAND:-orca}" orchestration send --to ${shellQuote(`run:${protocol.runId}`)} --run ${shellQuote(protocol.runId)} --type status --thread-id "$QUESTION_ID" --subject '${PROGRESS_SUBJECT}' --payload ${shellQuote(payload)} --body "$PUBLIC_UPDATE"`,
    'Set PUBLIC_UPDATE to a one-line user-facing milestone, not a transcript, tool trace, command, result, credential, or reasoning. Do not send another topic, worker, callback, or direct Orca user activity as progress. A coarse activity description is not a native tool event.',
    'Do not use native reply or botmux send for progress. For the final, use native orchestration reply to the original question exactly once. Stop all updates when you send it.',
    '</botmux_coordinator_progress>',
  ].join('\n');
}

export function coordinatorProgress(
  inbox: readonly OrchestrationMail[], expected: BotChatTurnProtocol, questionId: string,
): string[] {
  return orderBotChatMessages(inbox).flatMap((mail) => {
    const p = mail.payload;
    if (mail.id === questionId || mail.type !== 'status' || mail.subject !== PROGRESS_SUBJECT
      || mail.from !== `orca_session_id:${normalizeChatId(expected.chatId)}`
      || mail.to !== `run:${expected.runId}` || mail.raw.run_id !== expected.runId
      || mail.threadId !== questionId || !p || p.schema !== COORDINATOR_PROGRESS_SCHEMA || p.kind !== 'progress'
      || p.chatId !== expected.chatId || p.turnId !== expected.turnId || p.generation !== expected.generation
      || p.requestTag !== expected.requestTag || (p.requestId !== undefined && p.requestId !== questionId)
      || p.botAnswer !== undefined || typeof mail.body !== 'string') return [];
    const body = mail.body.trim();
    // No terminal controls or oversized/raw dumps. Only the explicit public body is emitted.
    return body && Buffer.byteLength(body) <= MAX_BYTES && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(body) ? [body] : [];
  });
}

/** Full Run mail is required: compact check results omit destination and Run. */
export function matchesCoordinatorChannel(
  mail: OrchestrationMail, expected: BotChatTurnProtocol, questionId: string, subject: string, schema: string,
): boolean {
  const p = mail.payload;
  return mail.id !== questionId && mail.type === 'status' && mail.subject === subject
    && mail.from === `orca_session_id:${normalizeChatId(expected.chatId)}`
    && mail.to === `run:${expected.runId}` && mail.raw.run_id === expected.runId && mail.threadId === questionId
    && p?.schema === schema && p.chatId === expected.chatId && p.turnId === expected.turnId
    && p.generation === expected.generation && p.requestTag === expected.requestTag && p.botAnswer === undefined;
}
