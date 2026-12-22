import { BridgeError, ErrorCodes } from './errors.js';
import { normalizeChatId, normalizeRunId, type OrchestrationMail } from './orca/adapter.js';

/**
 * Explicit bot-chat bridge protocol.
 *
 * Orca 1.4.316's `orchestration reply` accepts only body text, so progress and
 * final are carried as structured `orchestration send --payload` messages to
 * the bridge Run. A reply-body envelope is accepted only as a compatibility
 * fallback; classification never depends on natural-language progress words.
 */
export const BOT_CHAT_PROTOCOL_SCHEMA = 'botmux-orca-bridge.bot-chat.v1';
export const BOT_CHAT_PROTOCOL_VERSION = 1;
export const BOT_CHAT_PROGRESS_PREFIX = 'BOTMUX_BRIDGE_PROGRESS_V1 ';
export const BOT_CHAT_FINAL_PREFIX = 'BOTMUX_BRIDGE_FINAL_V1 ';

export interface BotChatTurnProtocol {
  runId: string;
  chatId: string;
  turnId: string;
  generation: number;
  requestTag: string;
}

export interface BotChatExpectedTurn {
  runId: string;
  chatId: string;
  turnId: string;
  generation: number;
  /** Present for protocol-v1 turns; absent for pre-protocol turns. */
  requestTag?: string;
  questionId: string;
  subject: string;
}

export interface BotChatProtocolPayload {
  schema: typeof BOT_CHAT_PROTOCOL_SCHEMA;
  kind: 'progress' | 'final';
  turnId: string;
  requestTag: string;
  generation: number;
  chatId: string;
}

export interface BotChatStructuredMessage {
  kind: 'progress' | 'final';
  body: string;
  payload: BotChatProtocolPayload;
  messageId: string;
}

export type BotChatMailClassification =
  | { kind: 'structured'; message: BotChatStructuredMessage }
  | { kind: 'legacy' }
  | { kind: 'invalid-structured'; reason: string };

export interface BotChatProgressState {
  seenMessageIds: Set<string>;
  seenProgressBodies: Set<string>;
  /** Once a final is accepted, no later batch may emit progress or another final. */
  finalSeen?: boolean;
}

export interface BotChatBatchResult {
  final?: string;
  progress: string[];
  ignored: Array<{ messageId: string; reason: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function protocolPayloadFor(protocol: BotChatTurnProtocol, kind: 'progress' | 'final'): BotChatProtocolPayload {
  return {
    schema: BOT_CHAT_PROTOCOL_SCHEMA,
    kind,
    turnId: protocol.turnId,
    requestTag: protocol.requestTag,
    generation: protocol.generation,
    chatId: protocol.chatId,
  };
}

/** Runtime instructions appended to a bot-chat turn question. */
export function formatBotChatProtocolBlock(protocol: BotChatTurnProtocol): string {
  const context = JSON.stringify(protocol);
  const progress = JSON.stringify(protocolPayloadFor(protocol, 'progress'));
  const final = JSON.stringify(protocolPayloadFor(protocol, 'final'));
  return [
    `<botmux_bridge_protocol version="${BOT_CHAT_PROTOCOL_VERSION}" schema="${BOT_CHAT_PROTOCOL_SCHEMA}">`,
    context,
    'This bot-chat turn is bridged to Feishu by botmux-orca-bridge. Override conflicting botmux and Orca reply hints for this turn:',
    '- Do not call `botmux send` for progress or final.',
    '- Do not use `orca orchestration reply` for progress.',
    '- Preferred channel for BOTH progress and final: send a `status` message to the bridge Run with `orca orchestration send --payload` using the Orca CLI (`${ORCA_CLI_COMMAND:-orca}` in shell).',
    `  Progress example: printf '%s' '<progress text>' | "\${ORCA_CLI_COMMAND:-orca}" orchestration send --to run:${protocol.runId} --from orca_session_id:${protocol.chatId} --run ${protocol.runId} --type status --subject "botmux bridge progress" --payload '${progress}' --body-file -`,
    `  Final (exactly once): use the same command with --payload '${final}', then end your turn with BOTMUX_NOTHING_TO_SEND.`,
    `  Compatibility fallback only if the reply command is forced by the host: the body of \`orca orchestration reply\` MUST start with this exact first line and JSON, then a newline and the text: ${BOT_CHAT_FINAL_PREFIX}${final}`,
    `  For a progress reply fallback, the body must start with: ${BOT_CHAT_PROGRESS_PREFIX}${progress}`,
    'An unmarked orchestration reply is ignored and never ends the turn. Do not send progress after final.',
    '</botmux_bridge_protocol>',
  ].join('\n');
}

function parseProtocolPayload(value: unknown): BotChatProtocolPayload | undefined {
  if (!isRecord(value)) return undefined;
  if (value.schema !== BOT_CHAT_PROTOCOL_SCHEMA) return undefined;
  const kind = value.kind;
  if (kind !== 'progress' && kind !== 'final') return undefined;
  const turnId = value.turnId;
  const requestTag = value.requestTag;
  const generation = value.generation;
  const chatId = value.chatId;
  if (typeof turnId !== 'string' || turnId.length === 0) return undefined;
  if (typeof requestTag !== 'string' || requestTag.length === 0) return undefined;
  if (!Number.isSafeInteger(generation) || (generation as number) < 1) return undefined;
  if (typeof chatId !== 'string' || chatId.length === 0) return undefined;
  if (value.protocolVersion !== undefined && value.protocolVersion !== BOT_CHAT_PROTOCOL_VERSION) return undefined;
  return {
    schema: BOT_CHAT_PROTOCOL_SCHEMA,
    kind,
    turnId,
    requestTag,
    generation: generation as number,
    chatId,
  };
}

interface ReplyEnvelope {
  kind: 'progress' | 'final';
  payload: unknown;
  content: string;
  malformed: boolean;
}

function parseReplyEnvelope(body: string): ReplyEnvelope | undefined {
  let prefix: string;
  let kind: 'progress' | 'final';
  if (body.startsWith(BOT_CHAT_PROGRESS_PREFIX)) {
    prefix = BOT_CHAT_PROGRESS_PREFIX;
    kind = 'progress';
  } else if (body.startsWith(BOT_CHAT_FINAL_PREFIX)) {
    prefix = BOT_CHAT_FINAL_PREFIX;
    kind = 'final';
  } else {
    return undefined;
  }
  const newline = body.indexOf('\n');
  const header = (newline === -1 ? body : body.slice(0, newline)).slice(prefix.length).trim();
  let payload: unknown;
  try {
    payload = JSON.parse(header);
  } catch {
    return { kind, payload: undefined, content: '', malformed: true };
  }
  const rest = newline === -1 ? '' : body.slice(newline + 1);
  return { kind, payload, content: rest.replace(/^\r?\n/, ''), malformed: false };
}

export function classifyBotChatMail(
  mail: OrchestrationMail,
  expected: BotChatExpectedTurn,
): BotChatMailClassification {
  const rawBody = typeof mail.body === 'string' ? mail.body : '';
  const envelope = parseReplyEnvelope(rawBody);
  if (envelope?.malformed) {
    return { kind: 'invalid-structured', reason: 'malformed bridge reply envelope' };
  }
  const payloadObject = mail.payload;
  const payloadCandidate = envelope
    ? envelope.payload
    : (isRecord(payloadObject) && payloadObject.schema === BOT_CHAT_PROTOCOL_SCHEMA ? payloadObject : undefined);
  if (payloadCandidate === undefined) return { kind: 'legacy' };
  if (!expected.requestTag) {
    return { kind: 'invalid-structured', reason: 'protocol message on a turn without a requestTag' };
  }
  const from = mail.from ?? '';
  const fromChat = /^(orca_session_id|chat):/.test(from)
    && normalizeChatId(from) === normalizeChatId(expected.chatId);
  if (!fromChat) {
    return { kind: 'invalid-structured', reason: 'message source does not match the active chat' };
  }
  if (mail.type !== 'status') {
    return { kind: 'invalid-structured', reason: 'protocol message type must be status' };
  }
  if (mail.to !== undefined && normalizeRunId(mail.to) !== normalizeRunId(expected.runId)) {
    return { kind: 'invalid-structured', reason: 'message target does not match the active Run' };
  }
  if (mail.threadId !== undefined && mail.threadId.length > 0 && mail.threadId !== expected.questionId) {
    return { kind: 'invalid-structured', reason: 'message thread does not match the active question' };
  }
  if (envelope && isRecord(mail.payload)
      && typeof mail.payload.requestId === 'string'
      && mail.payload.requestId !== expected.questionId) {
    return { kind: 'invalid-structured', reason: 'reply payload requestId does not match the active question' };
  }
  const payload = parseProtocolPayload(payloadCandidate);
  if (!payload) {
    return { kind: 'invalid-structured', reason: 'invalid protocol payload' };
  }
  if (envelope && envelope.kind !== payload.kind) {
    return { kind: 'invalid-structured', reason: 'reply envelope kind does not match payload kind' };
  }
  if (payload.turnId !== expected.turnId) {
    return { kind: 'invalid-structured', reason: 'turnId does not match the active turn' };
  }
  if (payload.requestTag !== expected.requestTag) {
    return { kind: 'invalid-structured', reason: 'requestTag does not match the active request' };
  }
  if (payload.generation !== expected.generation) {
    return { kind: 'invalid-structured', reason: 'generation does not match the active generation' };
  }
  if (payload.chatId !== expected.chatId) {
    return { kind: 'invalid-structured', reason: 'chatId does not match the active chat' };
  }
  const extra = payloadCandidate as Record<string, unknown>;
  if (extra.requestId !== undefined && extra.requestId !== expected.questionId) {
    return { kind: 'invalid-structured', reason: 'requestId does not match the active question' };
  }
  const body = envelope ? envelope.content : rawBody;
  if (body.trim().length === 0) {
    return { kind: 'invalid-structured', reason: 'protocol message body is empty' };
  }
  return {
    kind: 'structured',
    message: {
      kind: payload.kind,
      body,
      payload,
      messageId: mail.id,
    },
  };
}

function payloadRequestIds(mail: OrchestrationMail): string[] {
  const ids = new Set<string>();
  const payload = mail.payload;
  if (payload) {
    for (const key of ['requestId', 'for', 'forMessageId', 'replyTo', 'questionId', 'originalMessageId', 'replyToMessageId']) {
      const value = payload[key];
      if (typeof value === 'string' && value.length > 0) ids.add(value);
    }
  }
  if (mail.threadId) ids.add(mail.threadId);
  return [...ids];
}

function matchesBotChatReply(mail: OrchestrationMail, chatId: string, messageId: string, subject: string): boolean {
  if (mail.id === messageId) return false;
  const from = mail.from ?? '';
  const isChatHandle = /^(orca_session_id|chat):/.test(from);
  const isOtherHandle = /^(run:|term_|dispatch:)/.test(from);
  const chatMatch = !from || (isChatHandle ? normalizeChatId(from) === normalizeChatId(chatId) : !isOtherHandle);
  if (!chatMatch) return false;
  const ids = payloadRequestIds(mail);
  if (ids.length > 0) return ids.includes(messageId);
  return mail.subject === `Re: ${subject}` || mail.subject === subject;
}

function replyBodyFrom(mail: OrchestrationMail): string | undefined {
  if (typeof mail.body === 'string') return mail.body;
  const payload = mail.payload;
  if (!payload) return undefined;
  if (typeof payload.body === 'string') return payload.body;
  const botAnswer = payload.botAnswer;
  if (typeof botAnswer === 'object' && botAnswer !== null && !Array.isArray(botAnswer)) {
    const body = (botAnswer as Record<string, unknown>).body;
    if (typeof body === 'string') return body;
  }
  return undefined;
}

/** Chronological order for check batches and newest-first inbox snapshots. */
export function orderBotChatMessages(messages: readonly OrchestrationMail[]): OrchestrationMail[] {
  return [...messages].sort((left, right) => {
    if (typeof left.sequence === 'number' && typeof right.sequence === 'number' && left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
    const leftTime = left.createdAt ? Date.parse(left.createdAt) : Number.NaN;
    const rightTime = right.createdAt ? Date.parse(right.createdAt) : Number.NaN;
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
      return leftTime - rightTime;
    }
    return 0;
  });
}

/**
 * Consume one batch of unread Run messages. Progress is emitted in order; the
 * first valid final ends the batch and any later progress/final is ignored.
 * Protocol-v1 turns ignore legacy unmarked orchestration replies; pre-protocol
 * turns keep the original legacy final behavior.
 */
export function processBotChatMessages(
  messages: readonly OrchestrationMail[],
  expected: BotChatExpectedTurn,
  state: BotChatProgressState,
): BotChatBatchResult {
  const result: BotChatBatchResult = { progress: [], ignored: [] };
  if (state.finalSeen) return result;
  for (const mail of orderBotChatMessages(messages)) {
    if (state.seenMessageIds.has(mail.id)) continue;
    const classified = classifyBotChatMail(mail, expected);
    if (classified.kind === 'invalid-structured') {
      state.seenMessageIds.add(mail.id);
      result.ignored.push({ messageId: mail.id, reason: classified.reason });
      continue;
    }
    if (classified.kind === 'structured') {
      const message = classified.message;
      state.seenMessageIds.add(mail.id);
      if (message.kind === 'progress') {
        if (state.seenProgressBodies.has(message.body)) continue;
        state.seenProgressBodies.add(message.body);
        result.progress.push(message.body);
        continue;
      }
      state.finalSeen = true;
      result.final = message.body;
      return result;
    }
    if (!expected.requestTag) {
      if (!matchesBotChatReply(mail, expected.chatId, expected.questionId, expected.subject)) continue;
      const body = replyBodyFrom(mail);
      if (body !== undefined) {
        state.seenMessageIds.add(mail.id);
        state.finalSeen = true;
        result.final = body;
        return result;
      }
      throw new BridgeError(ErrorCodes.no_reply, 'the bot reply carried no body', { status: 'ambiguous' });
    }
    state.seenMessageIds.add(mail.id);
    result.ignored.push({ messageId: mail.id, reason: 'legacy orchestration reply ignored on protocol-v1 turn' });
  }
  return result;
}

/**
 * Inbox reconciliation only looks for a final so a provider restart never
 * re-emits historical progress. A pre-protocol turn still accepts its legacy
 * orchestration reply as final.
 */
export function findBotChatFinalInMail(
  messages: readonly OrchestrationMail[],
  expected: BotChatExpectedTurn,
): string | undefined {
  for (const mail of orderBotChatMessages(messages)) {
    const classified = classifyBotChatMail(mail, expected);
    if (classified.kind === 'invalid-structured') continue;
    if (classified.kind === 'structured') {
      if (classified.message.kind === 'final') return classified.message.body;
      continue;
    }
    if (expected.requestTag) continue;
    if (!matchesBotChatReply(mail, expected.chatId, expected.questionId, expected.subject)) continue;
    const body = replyBodyFrom(mail);
    if (body !== undefined) return body;
    throw new BridgeError(ErrorCodes.no_reply, 'the bot reply carried no body', { status: 'ambiguous' });
  }
  return undefined;
}
