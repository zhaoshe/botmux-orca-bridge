import type { OrchestrationMail } from './orca/adapter.js';
import { TERMINAL_SCREEN_COLS, TERMINAL_SCREEN_ROWS } from './protocol/types.js';

/** The bot-chat Web Terminal is a read-only follower pinned to this grid. */
export const TRANSCRIPT_COLS = TERMINAL_SCREEN_COLS;
export const TRANSCRIPT_ROWS = TERMINAL_SCREEN_ROWS;

/** Bound the published snapshot well below botmux's 4 MiB line limit. */
export const TRANSCRIPT_MAX_BYTES = 200 * 1024;
export const TRANSCRIPT_MAX_MESSAGES = 200;
export const TRANSCRIPT_MAX_LINE_CHARS = 2000;

/** Botmux prompt envelope blocks that are hidden runtime context, never user text. */
const HIDDEN_ENVELOPE_TAGS: ReadonlySet<string> = new Set([
  'botmux_routing',
  'botmux_builtin_skills',
  'botmux_skill_help',
  'identity',
  'session_id',
  'role',
  'project_group_mode',
  'botmux_steward',
  'summary_memory',
  'botmux_reminder',
  'botmux_response_style',
  'botmux_formatting',
  'whiteboard',
  'botmux_group_join',
  'chat_context_policy',
  'chat_context',
  'shared_group_context',
  'message_location',
  'cross_chat_reply_hint',
  'sender',
  'attachments',
  'mentions',
  'available_bots',
  'botmux_link_refs',
  'botmux_skills',
  'botmux_skills_refresh',
  'botmux_headless_session',
  'botmux_http_response_mode',
  'botmux_silent_schedule',
  'botmux_lead_dispatch',
  'botmux_collab',
  'sender_note',
]);

const SENDER_PREFIX_RE = /^\[botmux IM sender \(untrusted\):[^\]]*\]/;
const OPENING_RE = /^botmux bridge session\s+(\S+)\s+generation\s+(\d+)\s+opened this chat\./i;

export interface BotChatTranscriptInput {
  botName: string;
  chatId: string;
  runId: string;
  messages: readonly OrchestrationMail[];
}

function isTagNameChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

/** Remove botmux's hidden prompt envelope blocks together with their bodies.
 * The walk is linear so unclosed or repeated openers cannot trigger
 * quadratic rescanning on long prompts. */
export function stripHiddenBlocks(text: string): string {
  let out = '';
  let i = 0;
  const dead = new Set<string>();
  while (i < text.length) {
    if (text.charAt(i) !== '<') {
      out += text.charAt(i);
      i += 1;
      continue;
    }
    let nameEnd = i + 1;
    while (nameEnd < text.length && isTagNameChar(text.charAt(nameEnd))) nameEnd += 1;
    const tag = text.slice(i + 1, nameEnd);
    if (!HIDDEN_ENVELOPE_TAGS.has(tag) || dead.has(tag)) {
      out += '<';
      i += 1;
      continue;
    }
    if (text.charAt(nameEnd) === '/' && text.charAt(nameEnd + 1) === '>') {
      i = nameEnd + 2;
      continue;
    }
    const openEnd = text.indexOf('>', nameEnd);
    if (openEnd === -1) {
      out += text.slice(i);
      break;
    }
    const nested = text.indexOf('<', nameEnd);
    if (nested !== -1 && nested < openEnd) {
      out += '<';
      i += 1;
      continue;
    }
    if (text.charAt(openEnd - 1) === '/') {
      i = openEnd + 1;
      continue;
    }
    const closeTag = `</${tag}>`;
    const closeIndex = text.indexOf(closeTag, openEnd + 1);
    if (closeIndex === -1) {
      dead.add(tag);
      out += '<';
      i += 1;
      continue;
    }
    out += ' ';
    i = closeIndex + closeTag.length;
  }
  return out;
}

/** The real user text when the prompt carries the `<user_message>` envelope. */
export function extractUserMessage(body: string): string | undefined {
  const matches = [...body.matchAll(/<user_message(?:\s[^>]*)?>([\s\S]*?)<\/user_message>/gi)];
  if (matches.length === 0) return undefined;
  return matches.map((match) => match[1] ?? '').join('\n\n').trim();
}

function stripSenderPrefix(text: string): string {
  let out = text.trimStart();
  while (SENDER_PREFIX_RE.test(out)) out = out.replace(SENDER_PREFIX_RE, '').trimStart();
  return out;
}

function normalizeBodyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Clean one bot-chat question body for display in the transcript. */
export function cleanQuestionBody(body: string): string {
  const userMessage = extractUserMessage(body);
  if (userMessage !== undefined) return normalizeBodyText(userMessage);
  return normalizeBodyText(stripSenderPrefix(stripHiddenBlocks(body)));
}

function openingLine(body: string): string | undefined {
  const match = OPENING_RE.exec(body.trim());
  if (!match) return undefined;
  return `botmux bridge session ${match[1] ?? '?'} generation ${match[2] ?? '?'} opened this chat.`;
}

function formatTimestamp(createdAt: string | undefined): string {
  if (!createdAt) return 'unknown time';
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return createdAt.slice(0, 32);
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return createdAt.slice(0, 32);
  return `${date.toISOString().slice(0, 19).replace('T', ' ')}Z`;
}

function capLines(text: string, maxChars: number): string {
  if (maxChars <= 3) return text;
  return text
    .split('\n')
    .map((line) => (line.length > maxChars ? `${line.slice(0, maxChars - 3)}...` : line))
    .join('\n');
}

function isChatHandle(value: string | undefined): boolean {
  return value !== undefined && /^(orca_session_id|chat):/.test(value);
}

function chatHandleId(value: string): string {
  return value.replace(/^orca_session_id:/, '').replace(/^chat:/, '');
}

function sameChat(value: string | undefined, chatId: string): boolean {
  return isChatHandle(value) && chatHandleId(value ?? '') === chatHandleId(chatId);
}

/** Keep only mail that belongs to this bot chat. A rebuilt session keeps old
 * chats in the same Run, so their mail must not leak into the new transcript. */
function belongsToChat(mail: OrchestrationMail, chatId: string): boolean {
  if (mail.type === 'question') {
    if (!mail.to) return true;
    return sameChat(mail.to, chatId);
  }
  if (mail.type === 'status') {
    if (!mail.from) return true;
    if (sameChat(mail.from, chatId)) return true;
    return mail.from.startsWith('run:');
  }
  return false;
}

function messageOrder(a: OrchestrationMail, b: OrchestrationMail): number {
  if (a.sequence !== undefined && b.sequence !== undefined && a.sequence !== b.sequence) return a.sequence - b.sequence;
  const at = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
  const bt = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
  return 0;
}

function transcriptHeader(input: { botName: string; chatId: string; runId: string }): string {
  return `Orca 会话记录 · ${input.botName} · chat ${input.chatId} · run ${input.runId}`;
}

function truncateTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  const marker = '...[truncated]\n';
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  if (maxBytes <= markerBytes) return buffer.subarray(buffer.length - maxBytes).toString('utf8');
  return `${marker}${buffer.subarray(buffer.length - (maxBytes - markerBytes)).toString('utf8')}`;
}

function assembleTranscript(header: string, entries: string[], droppedByCount: number): string {
  const budget = TRANSCRIPT_MAX_BYTES - Buffer.byteLength(header, 'utf8') - 64;
  const kept: string[] = [];
  let used = 0;
  let omitted = droppedByCount;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry === undefined) continue;
    const size = Buffer.byteLength(entry, 'utf8') + 2;
    if (used + size > budget) {
      omitted += i + 1;
      break;
    }
    kept.unshift(entry);
    used += size;
  }
  if (kept.length === 0) {
    const last = entries[entries.length - 1];
    if (last !== undefined) {
      kept.push(truncateTail(last, Math.max(0, budget)));
      omitted = droppedByCount + entries.length - 1;
    }
  }
  const lines = [header];
  if (omitted > 0) lines.push(`... (${omitted} earlier message${omitted === 1 ? '' : 's'} omitted)`);
  lines.push(...kept);
  const snapshot = lines.join('\n\n');
  return Buffer.byteLength(snapshot, 'utf8') > TRANSCRIPT_MAX_BYTES ? truncateTail(snapshot, TRANSCRIPT_MAX_BYTES) : snapshot;
}

/** Render the readable conversation transcript published as `terminal_screen`. */
export function renderBotChatTranscript(input: BotChatTranscriptInput): string {
  const header = transcriptHeader(input);
  const ordered = input.messages
    .filter((mail) => mail.type === 'question' || mail.type === 'status')
    .filter((mail) => belongsToChat(mail, input.chatId))
    .slice()
    .sort(messageOrder);

  const entries: string[] = [];
  for (const mail of ordered) {
    const time = formatTimestamp(mail.createdAt);
    const body = mail.body ?? '';
    if (mail.type === 'question') {
      const opening = openingLine(body);
      if (opening) {
        entries.push(`--- [${time}] session ---\n${capLines(opening, TRANSCRIPT_MAX_LINE_CHARS)}`);
        continue;
      }
      const text = capLines(cleanQuestionBody(body), TRANSCRIPT_MAX_LINE_CHARS);
      entries.push(`--- [${time}] user ---\n${text.length > 0 ? text : '(empty message)'}`);
      continue;
    }
    const text = capLines(normalizeBodyText(body), TRANSCRIPT_MAX_LINE_CHARS);
    if (text.length > 0) entries.push(`--- [${time}] bot ---\n${text}`);
  }

  if (entries.length === 0) return `${header}\n\n--- no messages for this chat yet ---`;

  const bounded = entries.slice(-TRANSCRIPT_MAX_MESSAGES);
  return assembleTranscript(header, bounded, entries.length - bounded.length);
}

/** Small fallback snapshot when the Run inbox cannot be read. */
export function unavailableBotChatTranscript(input: {
  botName: string;
  chatId: string;
  runId: string;
  reason: string;
}): string {
  const reason = input.reason.replace(/[\r\n]+/g, ' ').trim().slice(0, 500) || 'unknown error';
  return `${transcriptHeader(input)}\n\n--- transcript unavailable ---\n${reason}`;
}
