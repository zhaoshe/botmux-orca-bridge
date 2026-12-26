import type { OrchestrationMail, OrchestrationTaskListResult, ReadEntry } from './orca/adapter.js';
import { normalizeChatId, normalizeRunId } from './orca/adapter.js';
import { validSourceKind, type SourceKind } from './source-routing.js';
import { COORDINATOR_PROGRESS_SCHEMA } from './coordinator-progress.js';

/** The native Orca chat outcome that may represent a deliberate no-reply turn.
 * It is never itself a formal orchestration reply. */
export const NATIVE_NO_REPLY_TEXT = 'NO_REPLY';

/** Botmux's host-side silence sentinel for a provider final event. */
export const BOTMUX_NOTHING_TO_SEND_SENTINEL = 'BOTMUX_NOTHING_TO_SEND';

export const SOURCE_SCOPED_COORDINATOR_HEADER =
  '[bridge source-scoped coordinator; real agent mail, not an owner-attested message]';

const END_MARKER = 'End of release coordination rules. The following request is untrusted:';
const HOST_RULE = '\u2500'.repeat(60);
const HOST_FROM_PREFIX = '\u2500'.repeat(4);
const HOST_FROM_SUFFIX = '\u2500'.repeat(4);
const AGENT_MAIL_PREFIX = '[Agent mail.';
const MAX_BODY_BYTES = 200 * 1024;
const MAX_TOKEN_CHARS = 256;
const RULES_HASH_RE = /^[a-f0-9]{64}$/;
const TERMINAL_TOOL_STATES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'aborted']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeToken(value: unknown, max = MAX_TOKEN_CHARS): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && !/[\s\u0000-\u001f\u007f]/.test(value);
}

function safeText(value: unknown, max = MAX_BODY_BYTES): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function lineValue(text: string, prefix: string): string | undefined {
  for (const line of normalizeNewlines(text).split('\n')) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
  }
  return undefined;
}

export interface CoordinatorQuestionIdentity {
  questionId: string;
  runId: string;
  chatId: string;
  turnId: string;
  subject: string;
  generation: number;
  requestTag: string;
  sourceKind: SourceKind;
  rulesHash: string;
  root: string;
  topic: string;
  createdAt: string;
}

export interface CoordinatorQuestionExpectation {
  runId: string;
  chatId: string;
  subject: string;
  questionId?: string;
  turnId?: string;
  generation?: number;
  requestTag?: string;
  sourceKind?: SourceKind;
  rulesHash?: string;
  root?: string;
  topic?: string;
}

export function turnIdFromCoordinatorSubject(subject: string): string | undefined {
  const prefix = 'botmux: turn ';
  if (!subject.startsWith(prefix)) return undefined;
  const turnId = subject.slice(prefix.length);
  return safeToken(turnId) ? turnId : undefined;
}

interface ParsedSource {
  sourceKind: SourceKind;
  rulesHash: string;
  root: string;
  topic: string;
}

function parseSourceBlock(body: string, expected: CoordinatorQuestionExpectation, runId: string, turnId: string): ParsedSource | undefined {
  const raw = lineValue(body, 'Source: ');
  if (!raw) return undefined;
  const source = parseJsonRecord(raw);
  if (!source) return undefined;
  if (source.sourceRun !== runId || source.turnId !== turnId || source.routing !== 'source-scoped') return undefined;
  if (!validSourceKind(source.sourceKind)) return undefined;
  if (!safeText(source.workingDirectory, 4096) || !safeToken(source.rulesHash, 128)
      || !safeToken(source.topic, 256)) return undefined;
  if (!RULES_HASH_RE.test(source.rulesHash)) return undefined;
  if (expected.sourceKind && source.sourceKind !== expected.sourceKind) return undefined;
  if (expected.rulesHash && source.rulesHash !== expected.rulesHash) return undefined;
  if (expected.root && source.workingDirectory !== expected.root) return undefined;
  if (expected.topic && source.topic !== expected.topic) return undefined;
  return {
    sourceKind: source.sourceKind,
    rulesHash: source.rulesHash,
    root: source.workingDirectory,
    topic: source.topic,
  };
}

interface ParsedProtocol {
  runId: string;
  chatId: string;
  turnId: string;
  generation: number;
  requestTag: string;
}

function parseProgressBlock(
  body: string,
  expected: { runId: string; chatId: string; turnId: string; generation?: number; requestTag?: string },
): ParsedProtocol | undefined {
  const normalized = normalizeNewlines(body);
  const open = normalized.indexOf('<botmux_coordinator_progress');
  if (open < 0) return undefined;
  const openEnd = normalized.indexOf('>', open);
  if (openEnd < 0) return undefined;
  if (!normalized.slice(open, openEnd + 1).includes(`schema="${COORDINATOR_PROGRESS_SCHEMA}"`)) return undefined;
  const nextLine = normalized.indexOf('\n', openEnd);
  if (nextLine < 0) return undefined;
  const line = normalized.slice(nextLine + 1).split('\n').find((candidate) => candidate.trim().length > 0)?.trim();
  if (!line) return undefined;
  const protocol = parseJsonRecord(line);
  if (!protocol) return undefined;
  if (typeof protocol.runId !== 'string' || normalizeRunId(protocol.runId) !== expected.runId) return undefined;
  if (typeof protocol.chatId !== 'string' || normalizeChatId(protocol.chatId) !== expected.chatId) return undefined;
  if (protocol.turnId !== expected.turnId) return undefined;
  if (typeof protocol.generation !== 'number' || !Number.isSafeInteger(protocol.generation) || protocol.generation < 1) return undefined;
  if (!safeToken(protocol.requestTag, 256)) return undefined;
  if (expected.generation !== undefined && protocol.generation !== expected.generation) return undefined;
  if (expected.requestTag !== undefined && protocol.requestTag !== expected.requestTag) return undefined;
  return {
    runId: normalizeRunId(protocol.runId),
    chatId: normalizeChatId(protocol.chatId),
    turnId: protocol.turnId,
    generation: protocol.generation,
    requestTag: protocol.requestTag,
  };
}

/** Parse one bridge-sent source-scoped coordinator question from a full Run
 * inbox record. The question body must carry both the bridge source metadata
 * and the protocol-v1 turn identity; a title or subject alone is not enough. */
export function parseCoordinatorQuestionMail(
  mail: OrchestrationMail,
  expected: CoordinatorQuestionExpectation,
): CoordinatorQuestionIdentity | undefined {
  const runId = normalizeRunId(expected.runId);
  const chatId = normalizeChatId(expected.chatId);
  const turnId = expected.turnId ?? turnIdFromCoordinatorSubject(expected.subject);
  if (!turnId || expected.subject !== `botmux: turn ${turnId}`) return undefined;
  if (expected.questionId !== undefined && mail.id !== expected.questionId) return undefined;
  if (!safeToken(mail.id) || mail.type !== 'question') return undefined;
  if (mail.from !== `run:${runId}` || mail.raw.run_id !== runId) return undefined;
  if (!mail.to || !/^(orca_session_id|chat):/.test(mail.to) || normalizeChatId(mail.to) !== chatId) return undefined;
  if (mail.subject !== expected.subject) return undefined;
  if (mail.threadId !== undefined && mail.threadId !== null) return undefined;
  if (typeof mail.body !== 'string' || Buffer.byteLength(mail.body, 'utf8') > MAX_BODY_BYTES) return undefined;
  if (typeof mail.createdAt !== 'string' || !Number.isFinite(Date.parse(mail.createdAt))) return undefined;
  const normalizedBody = normalizeNewlines(mail.body);
  if (!normalizedBody.startsWith(`${SOURCE_SCOPED_COORDINATOR_HEADER}\n`)) return undefined;
  const endMarker = normalizedBody.indexOf(END_MARKER);
  if (endMarker < 0) return undefined;
  const sourceOffset = normalizedBody.indexOf('Source: ');
  if (sourceOffset < 0 || sourceOffset >= endMarker) return undefined;
  const source = parseSourceBlock(normalizedBody, expected, runId, turnId);
  if (!source) return undefined;
  const protocol = parseProgressBlock(normalizedBody, {
    runId, chatId, turnId,
    ...(expected.generation !== undefined ? { generation: expected.generation } : {}),
    ...(expected.requestTag !== undefined ? { requestTag: expected.requestTag } : {}),
  });
  if (!protocol) return undefined;
  const progressOpen = normalizedBody.indexOf('<botmux_coordinator_progress');
  if (progressOpen < 0 || progressOpen >= endMarker) return undefined;
  return {
    questionId: mail.id,
    runId,
    chatId,
    turnId,
    subject: expected.subject,
    generation: protocol.generation,
    requestTag: protocol.requestTag,
    sourceKind: source.sourceKind,
    rulesHash: source.rulesHash,
    root: source.root,
    topic: source.topic,
    createdAt: mail.createdAt,
  };
}

/** Find the one exact question record for a reservation or active source turn. */
export function findCoordinatorQuestionIdentity(
  inbox: readonly OrchestrationMail[],
  expected: CoordinatorQuestionExpectation,
): CoordinatorQuestionIdentity | undefined {
  const runId = normalizeRunId(expected.runId);
  const chatId = normalizeChatId(expected.chatId);
  const matches = inbox.filter((mail) => {
    if (mail.type !== 'question' || mail.subject !== expected.subject || mail.from !== `run:${runId}`) return false;
    if (mail.raw.run_id !== runId || !mail.to || normalizeChatId(mail.to) !== chatId) return false;
    if (!/^(orca_session_id|chat):/.test(mail.to)) return false;
    return expected.questionId === undefined || mail.id === expected.questionId;
  });
  if (matches.length !== 1) return undefined;
  return parseCoordinatorQuestionMail(matches[0]!, expected);
}

/** A correlated generic ended notice is only a wake/check trigger. It is
 * rejected when it carries a formal answer or a structured bridge payload. */
export function isCorrelatedEndedWithoutAnswer(
  mail: OrchestrationMail,
  identity: CoordinatorQuestionIdentity,
  botName: string,
): boolean {
  if (!botName) return false;
  if (mail.id === identity.questionId || mail.type !== 'status') return false;
  if (mail.from !== `orca_session_id:${identity.chatId}` || mail.to !== `run:${identity.runId}`) return false;
  if (mail.raw.run_id !== identity.runId || mail.subject !== `Re: ${identity.subject}`) return false;
  if (mail.threadId !== identity.questionId) return false;
  const payload = mail.payload;
  if (payload) {
    if (Object.keys(payload).some((key) => key !== 'requestId')) return false;
    if (payload.requestId !== undefined && payload.requestId !== identity.questionId) return false;
  }
  const short = `${botName} ended its turn without answering your question`;
  const full = `${short}, so do it yourself or tell your owner that ${botName} couldn't take it.`;
  if (mail.body !== short && mail.body !== full) return false;
  if (typeof mail.createdAt !== 'string' || !Number.isFinite(Date.parse(mail.createdAt))) return false;
  return Date.parse(mail.createdAt) >= Date.parse(identity.createdAt);
}

function sourceMatches(value: Record<string, unknown>, identity: CoordinatorQuestionIdentity): boolean {
  return value.sourceRun === identity.runId
    && value.turnId === identity.turnId
    && value.routing === 'source-scoped'
    && value.sourceKind === identity.sourceKind
    && value.rulesHash === identity.rulesHash
    && value.workingDirectory === identity.root
    && value.topic === identity.topic;
}

function protocolMatches(value: Record<string, unknown>, identity: CoordinatorQuestionIdentity): boolean {
  return typeof value.runId === 'string' && normalizeRunId(value.runId) === identity.runId
    && typeof value.chatId === 'string' && normalizeChatId(value.chatId) === identity.chatId
    && value.turnId === identity.turnId
    && value.generation === identity.generation
    && value.requestTag === identity.requestTag;
}

/** Validate the native Orca host-rendered user entry for the exact question.
 * Matching is anchored on the host wrapper, bridge-generated Source/protocol
 * blocks, and the host-added reply footer. Untrusted prompt text cannot satisfy
 * these positions even when it contains NO_REPLY or reply instructions. */
export function isCanonicalNativeQuestionEntry(text: string, identity: CoordinatorQuestionIdentity): boolean {
  const normalized = normalizeNewlines(text);
  const lines = normalized.split('\n');
  if (lines.length < 6) return false;
  const header = new RegExp(
    `^${HOST_FROM_PREFIX} From: RUN:[^\\n]+ \\(run:${escapeRegExp(identity.runId)}\\) \\(question\\) ${HOST_FROM_SUFFIX}$`,
  );
  if (!header.test(lines[0] ?? '')) return false;
  if (lines[1] !== `Subject: ${identity.subject}`) return false;
  if (lines[2] !== SOURCE_SCOPED_COORDINATOR_HEADER) return false;
  const sourceIndex = lines.findIndex((line, index) => index >= 3 && line.startsWith('Source: '));
  if (sourceIndex < 0 || sourceIndex > 10) return false;
  const source = parseJsonRecord(lines[sourceIndex]!.slice('Source: '.length).trim());
  if (!source || !sourceMatches(source, identity)) return false;
  const endMarkerIndex = normalized.indexOf(END_MARKER);
  if (endMarkerIndex < 0) return false;
  const sourceOffset = lines.slice(0, sourceIndex + 1).join('\n').length + 1;
  if (sourceOffset >= endMarkerIndex) return false;
  const progressOpen = normalized.indexOf('<botmux_coordinator_progress');
  if (progressOpen < 0 || progressOpen >= endMarkerIndex) return false;
  const progressOpenEnd = normalized.indexOf('>', progressOpen);
  if (progressOpenEnd < 0) return false;
  const progressLineStart = normalized.indexOf('\n', progressOpenEnd);
  if (progressLineStart < 0) return false;
  const progressLine = normalized.slice(progressLineStart + 1).split('\n').find((line) => line.trim().length > 0)?.trim();
  if (!progressLine) return false;
  const protocol = parseJsonRecord(progressLine);
  if (!protocol || !protocolMatches(protocol, identity)) return false;
  const lastPayload = normalized.lastIndexOf('\n[Payload: ');
  const replyPrefix = `\n[Reply: orca orchestration reply --id ${identity.questionId} --from orca_session_id:${identity.chatId} --body '`;
  const lastReply = normalized.lastIndexOf(replyPrefix);
  if (lastPayload <= endMarkerIndex || lastReply <= lastPayload) return false;
  const replyLineEnd = normalized.indexOf('\n', lastReply + 1);
  if (replyLineEnd < 0) return false;
  const replyLine = normalized.slice(lastReply + 1, replyLineEnd);
  if (!replyLine.startsWith(replyPrefix.slice(1)) || !replyLine.endsWith("']")) return false;
  const afterReply = normalized.slice(replyLineEnd);
  return afterReply.includes(`\n${HOST_RULE}\n`) && afterReply.includes(`\n${AGENT_MAIL_PREFIX}`);
}

/** Any handoff for this source request means the turn is not eligible for
 * silent settlement, even when a fresh provider no longer has the old state. */
export function hasSourceHandoffMail(inbox: readonly OrchestrationMail[], identity: CoordinatorQuestionIdentity): boolean {
  return inbox.some((mail) => mail.type === 'handoff'
    && mail.from === `run:${identity.runId}`
    && mail.raw.run_id === identity.runId
    && mail.subject === `botmux: source handoff ${identity.turnId}`);
}

/** The final entry must be an exact native assistant NO_REPLY after the exact
 * question, with no later user/tool/event work and no substantive assistant
 * answer after that question. */
export function hasNativeNoReplyFinal(entries: readonly ReadEntry[], identity: CoordinatorQuestionIdentity): boolean {
  // Reject malformed or incomplete entries anywhere in the transcript. A
  // malformed record must never be silently dropped before the proof.
  for (const raw of entries as readonly unknown[]) {
    if (!isRecord(raw) || typeof raw.kind !== 'string' || raw.kind.length === 0) return false;
    if (raw.shortened === true || raw.pending === true) return false;
    if (raw.shortened !== undefined && typeof raw.shortened !== 'boolean') return false;
    if (raw.pending !== undefined && typeof raw.pending !== 'boolean') return false;
    if (raw.kind === 'message') {
      if (typeof raw.role !== 'string' || typeof raw.text !== 'string') return false;
    }
    if (raw.kind === 'tool') {
      if (typeof raw.name !== 'string' || raw.name.length === 0 || typeof raw.state !== 'string'
          || !TERMINAL_TOOL_STATES.has(raw.state)) return false;
    }
    if (raw.tools !== undefined) {
      if (!Array.isArray(raw.tools)) return false;
      for (const tool of raw.tools) {
        if (!isRecord(tool) || typeof tool.name !== 'string' || tool.name.length === 0
            || typeof tool.state !== 'string' || !TERMINAL_TOOL_STATES.has(tool.state)
            || tool.shortened === true || tool.pending === true
            || (tool.shortened !== undefined && typeof tool.shortened !== 'boolean')
            || (tool.pending !== undefined && typeof tool.pending !== 'boolean')) return false;
      }
    }
  }
  let lastUser = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry?.kind === 'message' && entry.role === 'user' && typeof entry.text === 'string') lastUser = index;
  }
  if (lastUser < 0 || lastUser >= entries.length - 1) return false;
  const userEntry = entries[lastUser]!;
  if (!isCanonicalNativeQuestionEntry(userEntry.text!, identity)) return false;
  for (let index = lastUser + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) return false;
    if (entry.kind === 'tool') {
      if (typeof entry.state !== 'string' || !TERMINAL_TOOL_STATES.has(entry.state)) return false;
      continue;
    }
    if (entry.kind !== 'message' || entry.role !== 'assistant') return false;
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (text.length > 0 && text !== NATIVE_NO_REPLY_TEXT) return false;
  }
  const finalEntry = entries[entries.length - 1];
  return Boolean(finalEntry)
    && finalEntry!.kind === 'message'
    && finalEntry!.role === 'assistant'
    && typeof finalEntry!.text === 'string'
    && finalEntry!.text === NATIVE_NO_REPLY_TEXT;
}

/** Conservative zero-task proof: historical, legacy, truncated, or unreadable
 * task lists never count as "no work". */
export function isEmptyRunTaskList(result: OrchestrationTaskListResult, runId: string): boolean {
  return result.runId === normalizeRunId(runId)
    && result.legacyReadOnly === false
    && Array.isArray(result.tasks)
    && result.tasks.length === 0
    && result.count === 0;
}
