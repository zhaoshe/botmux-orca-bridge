import { CHAT_UUID } from './config.js';
import type { BotChatTurnProtocol } from './bot-chat-protocol.js';
import { orderBotChatMessages } from './bot-chat-protocol.js';
import { matchesCoordinatorChannel, shellQuote } from './coordinator-progress.js';
import { BridgeError, ErrorCodes } from './errors.js';
import { normalizeChatId, type OrchestrationMail } from './orca/adapter.js';

export const COORDINATOR_ITEM_SCHEMA = 'botmux-orca-bridge.coordinator-item.v1';
export const ITEM_MILESTONE_PREFIX = 'BOTMUX_ITEM_MILESTONE_V1 ';
export const ITEM_BIND_SUBJECT = 'botmux coordinator item';
const EVENT_ID = /^e[1-9][0-9]{0,19}$/;
const STATUS_LABELS: Record<string, string> = {
  planned: 'Planned', in_progress: 'In progress', waiting: 'Waiting',
  needs_you: 'Needs you', done: 'Done', cancelled: 'Cancelled', canceled: 'Cancelled',
};
const STATUS_TEXT: Record<string, string> = {
  planned: '待开始', in_progress: '处理中', waiting: '等待中',
  needs_you: '待你确认', done: '已完成', cancelled: '已取消', canceled: '已取消',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface CoordinatorItemBinding extends BotChatTurnProtocol {
  questionId: string;
  botName: string;
  botId: string;
  itemUid: string;
  bindingMessageId: string;
  afterEventId: string;
  reportedState?: string;
}

export interface ItemEvent {
  id: string;
  kind: string;
  actor?: { kind?: unknown; botId?: unknown; chatId?: unknown };
  data?: { text?: unknown };
}

/** One verified native link on an Item (for example a dispatch worker). */
export interface ItemLink {
  kind: string;
  ref: string;
  state?: string;
  title?: string;
}

export interface ItemSnapshot {
  uid: string;
  number: number;
  /** Orca's Item owner name is nullable; ownership is verified by botId. */
  botName?: string;
  botId: string;
  title: string;
  status: string;
  /** The conversation that owns the Item, when Orca reports one. */
  chatId?: string;
  chatKind?: string;
  links?: ItemLink[];
  /** Latest public event id reported by Orca, when it reports one. */
  lastEventId?: string;
  /** Set when Orca returned one oldest-first page of a longer event history. */
  nextCursor?: string;
  events: ItemEvent[];
}

export function validItemBinding(value: unknown): value is CoordinatorItemBinding {
  if (!isRecord(value)) return false;
  const b = value;
  return ['runId', 'chatId', 'turnId', 'requestTag', 'questionId', 'botName', 'bindingMessageId'].every((k) =>
    typeof b[k] === 'string' && b[k].length > 0 && b[k].length <= 256)
    && typeof b.generation === 'number' && Number.isSafeInteger(b.generation) && b.generation >= 1
    && typeof b.itemUid === 'string' && CHAT_UUID.test(b.itemUid) && typeof b.botId === 'string' && CHAT_UUID.test(b.botId)
    && typeof b.afterEventId === 'string' && EVENT_ID.test(b.afterEventId)
    && (b.reportedState === undefined || (typeof b.reportedState === 'string' && /^[a-f0-9]{32}$/.test(b.reportedState)));
}

export function itemBindingFromMail(
  inbox: readonly OrchestrationMail[], expected: BotChatTurnProtocol, questionId: string, botName: string,
): CoordinatorItemBinding | undefined {
  const bindings = orderBotChatMessages(inbox).flatMap((mail) => {
    const p = mail.payload;
    if (!matchesCoordinatorChannel(mail, expected, questionId, ITEM_BIND_SUBJECT, COORDINATOR_ITEM_SCHEMA)
      || p?.kind !== 'bind' || p.runId !== expected.runId || p.questionId !== questionId || p.botName !== botName) return [];
    const binding = { ...expected, questionId, botName, botId: p.botId, itemUid: p.itemUid,
      bindingMessageId: mail.id, afterEventId: p.afterEventId };
    return validItemBinding(binding) ? [binding] : [];
  });
  if (new Set(bindings.map((b) => `${b.botId}:${b.itemUid}:${b.afterEventId}`)).size > 1) {
    throw new BridgeError(ErrorCodes.reconcile_failed, 'conflicting Item bindings for the source request');
  }
  return bindings[0];
}

/** True when a mail claims to be an Item binding for this question, even if it
 * is malformed. Source-scoped mode must not silently drop such a claim. */
export function hasItemBindMail(inbox: readonly OrchestrationMail[], expected: BotChatTurnProtocol, questionId: string): boolean {
  return inbox.some((mail) => mail.id !== questionId && mail.subject === ITEM_BIND_SUBJECT
    && mail.to === `run:${expected.runId}` && mail.from === `orca_session_id:${normalizeChatId(expected.chatId)}`
    && (!mail.threadId || mail.threadId === questionId));
}

export function bindingMatches(
  binding: CoordinatorItemBinding, expected: BotChatTurnProtocol, questionId: string, botName: string,
): boolean {
  return binding.runId === expected.runId && binding.chatId === expected.chatId && binding.turnId === expected.turnId
    && binding.generation === expected.generation && binding.requestTag === expected.requestTag
    && binding.questionId === questionId && binding.botName === botName;
}

export function parseItemSnapshot(raw: unknown): ItemSnapshot {
  const bad = () => new BridgeError(ErrorCodes.read_failed, 'public Item record or event cursor is unavailable');
  if (!isRecord(raw)) throw bad();
  const { item, events } = raw;
  if (!isRecord(item) || typeof item.uid !== 'string' || !CHAT_UUID.test(item.uid)
    || typeof item.number !== 'number' || !Number.isSafeInteger(item.number) || item.number < 1
    || typeof item.title !== 'string' || typeof item.status !== 'string' || !Object.keys(STATUS_LABELS).includes(item.status)
    || !isRecord(item.owner) || (item.owner.name !== null && item.owner.name !== undefined && typeof item.owner.name !== 'string')
    || typeof item.owner.botId !== 'string' || !CHAT_UUID.test(item.owner.botId)
    // A public page is bounded by the API page size (50); this is only a
    // sanity bound against an unbounded/malformed record.
    || !Array.isArray(events) || events.length > 1000) throw bad();
  const ownerName = typeof item.owner.name === 'string' && item.owner.name.length > 0 ? item.owner.name : undefined;
  let chatId: string | undefined;
  let chatKind: string | undefined;
  if (item.chat !== undefined && item.chat !== null) {
    if (!isRecord(item.chat)) throw bad();
    // The responsible chat is verified only when Orca reports a real UUID;
    // a missing or malformed id is never guessed from the title.
    if (typeof item.chat.id === 'string' && CHAT_UUID.test(item.chat.id)) chatId = item.chat.id;
    if (typeof item.chat.kind === 'string' && item.chat.kind.length > 0) chatKind = item.chat.kind;
  }
  let links: ItemLink[] | undefined;
  if (item.links !== undefined) {
    // Orca allows up to 1000 links on one Item.
    if (!Array.isArray(item.links) || item.links.length > 1000) throw bad();
    links = [];
    for (const link of item.links) {
      if (!isRecord(link) || typeof link.kind !== 'string' || typeof link.ref !== 'string'
        || link.kind.length === 0 || link.ref.length === 0 || link.ref.length > 256) throw bad();
      links.push({
        kind: link.kind,
        ref: link.ref,
        ...(typeof link.state === 'string' && link.state.length > 0 ? { state: link.state } : {}),
        ...(typeof link.title === 'string' && link.title.length > 0 ? { title: link.title.slice(0, 160) } : {}),
      });
    }
  }
  const ids = new Set<string>();
  for (const e of events) {
    if (!isRecord(e) || typeof e.id !== 'string' || !EVENT_ID.test(e.id) || ids.has(e.id) || typeof e.kind !== 'string') throw bad();
    ids.add(e.id);
  }
  let lastEventId: string | undefined;
  if (item.lastEventId !== undefined && item.lastEventId !== null) {
    if (typeof item.lastEventId !== 'string' || !EVENT_ID.test(item.lastEventId)) throw bad();
    lastEventId = item.lastEventId;
  }
  let nextCursor: string | undefined;
  if (raw.nextCursor !== undefined && raw.nextCursor !== null) {
    if (typeof raw.nextCursor !== 'string' || !EVENT_ID.test(raw.nextCursor)) throw bad();
    nextCursor = raw.nextCursor;
  }
  return { uid: item.uid, number: item.number, title: item.title, status: item.status,
    ...(ownerName ? { botName: ownerName } : {}), botId: item.owner.botId,
    ...(chatId ? { chatId } : {}), ...(chatKind ? { chatKind } : {}),
    ...(links !== undefined ? { links } : {}),
    ...(lastEventId ? { lastEventId } : {}),
    ...(nextCursor ? { nextCursor } : {}), events };
}

export function verifyItemOwner(snapshot: ItemSnapshot, binding: CoordinatorItemBinding): void {
  if (snapshot.uid !== binding.itemUid || snapshot.botId !== binding.botId
    || (snapshot.botName !== undefined && snapshot.botName !== binding.botName)) {
    throw new BridgeError(ErrorCodes.read_failed, 'public Item does not match the bound Bot and UID');
  }
}

function publicLine(text: unknown, max: number): text is string {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= max
    && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(text);
}

export function itemLabel(snapshot: ItemSnapshot): string {
  const title = publicLine(snapshot.title, 120) ? snapshot.title : '（标题已省略）';
  return `事项 ${snapshot.number} · ${title}`;
}

export function itemStatus(snapshot: ItemSnapshot): string {
  return STATUS_TEXT[snapshot.status]!;
}

/** Keep the persisted digest compatible; this identity is never displayed. */
export function itemStateLabel(snapshot: ItemSnapshot): string {
  const title = publicLine(snapshot.title, 120) ? snapshot.title : '(title omitted)';
  return `Item #${snapshot.number} · ${title} · ${STATUS_LABELS[snapshot.status]}`;
}

function eventOrder(id: string): bigint {
  return BigInt(id.slice(1));
}

function sortedEvents(events: readonly ItemEvent[]): ItemEvent[] {
  return [...events].sort((a, b) => {
    const x = eventOrder(a.id), y = eventOrder(b.id);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** Parse one explicit source-authorized public milestone for this exact
 * request. When an owning chat is known, a milestone attributed to a different
 * chat is ignored. This is the same envelope/authorization check used for
 * progress display; it is a bot-authored pass record, never proof of success. */
export function requestMilestoneEvent(
  event: ItemEvent, binding: CoordinatorItemBinding, owningChatId?: string,
): { eventId: string; text: string } | undefined {
  if (event.kind !== 'commented' || event.actor?.kind !== 'bot' || event.actor.botId !== binding.botId) return undefined;
  if (owningChatId && typeof event.actor.chatId === 'string'
    && normalizeChatId(event.actor.chatId) !== normalizeChatId(owningChatId)) return undefined;
  if (typeof event.data?.text !== 'string' || event.data.text.length > 4096
    || !event.data.text.startsWith(ITEM_MILESTONE_PREFIX)) return undefined;
  let p: Record<string, unknown>;
  try { p = JSON.parse(event.data.text.slice(ITEM_MILESTONE_PREFIX.length)); } catch { return undefined; }
  if (!p || p.runId !== binding.runId || p.questionId !== binding.questionId || p.turnId !== binding.turnId
    || p.requestTag !== binding.requestTag || p.generation !== binding.generation || p.itemUid !== binding.itemUid
    || p.botId !== binding.botId || !publicLine(p.text, 240)) return undefined;
  return { eventId: event.id, text: `${p.text}\n` };
}

export function itemUpdates(
  snapshot: ItemSnapshot, binding: CoordinatorItemBinding, initial: boolean,
): { cursor: string; milestones: Array<{ eventId: string; text: string }> } {
  verifyItemOwner(snapshot, binding);
  if (initial && !snapshot.events.some((e) => e.id === binding.afterEventId)) {
    throw new BridgeError(ErrorCodes.read_failed, 'the selected Item baseline cursor is not present in its public history');
  }
  let cursor = binding.afterEventId;
  const milestones: Array<{ eventId: string; text: string }> = [];
  for (const e of sortedEvents(snapshot.events)) {
    if (eventOrder(e.id) <= eventOrder(cursor)) continue;
    cursor = e.id;
    const milestone = requestMilestoneEvent(e, binding);
    if (milestone) milestones.push(milestone);
  }
  return { cursor, milestones };
}

/** Bounded complete-history read over the real public Item pagination:
 * `bot item show <uid> [--after <eventId>]` returns one oldest-first page of
 * at most 50 events plus `nextCursor` while more remain. */
export const MAX_ITEM_EVENT_PAGES = 40;
export const MAX_ITEM_EVENTS = 2000;

export type ItemPageReader = (after: string | undefined) => Promise<ItemSnapshot>;

function uniqueRequestTokens(binding: CoordinatorItemBinding): string[] {
  return (['questionId', 'turnId', 'requestTag'] as const)
    .filter((key) => typeof binding[key] === 'string' && binding[key].length > 0)
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(binding[key])}`);
}

function mentionsRequestExact(raw: string, binding: CoordinatorItemBinding): boolean {
  return uniqueRequestTokens(binding).some((token) => raw.includes(token));
}

/** True when an envelope carries every required field with a valid shape, so
 * a mismatch means "a different well-formed request", not corruption. */
function envelopeStructurallyComplete(p: Record<string, unknown>): boolean {
  return typeof p.runId === 'string' && p.runId.length > 0
    && typeof p.questionId === 'string' && p.questionId.length > 0
    && typeof p.turnId === 'string' && p.turnId.length > 0
    && typeof p.requestTag === 'string' && p.requestTag.length > 0
    && typeof p.generation === 'number' && Number.isSafeInteger(p.generation) && p.generation >= 1
    && typeof p.botId === 'string' && p.botId.length > 0
    && typeof p.itemUid === 'string' && p.itemUid.length > 0
    && publicLine(p.text, 240);
}

export type RequestMilestoneClassification =
  | { kind: 'none' }
  | { kind: 'match'; eventId: string; text: string }
  | { kind: 'uncertain'; eventId: string; reason: string };

/** Classify one bound-bot `BOTMUX_ITEM_MILESTONE_V1` comment for the
 * duplicate-dispatch fence.
 *
 * - `match`: a complete, valid exact-request milestone (refuse a second dispatch).
 * - `uncertain`: a bound-bot envelope that names this exact request
 *   (`questionId`, `turnId` or `requestTag`) but is malformed, truncated or
 *   incomplete (fail closed instead of assuming no prior execution).
 * - `none`: unrelated/other-request, forged, quoted or non-authorized prose. */
export function classifyRequestMilestone(
  event: ItemEvent, binding: CoordinatorItemBinding, owningChatId?: string,
): RequestMilestoneClassification {
  if (event.kind !== 'commented' || event.actor?.kind !== 'bot' || event.actor.botId !== binding.botId) return { kind: 'none' };
  if (owningChatId && typeof event.actor.chatId === 'string'
    && normalizeChatId(event.actor.chatId) !== normalizeChatId(owningChatId)) return { kind: 'none' };
  const raw = event.data?.text;
  if (typeof raw !== 'string' || !raw.startsWith(ITEM_MILESTONE_PREFIX)) return { kind: 'none' };
  const body = raw.slice(ITEM_MILESTONE_PREFIX.length);
  if (raw.length > 4096) {
    return mentionsRequestExact(body, binding)
      ? { kind: 'uncertain', eventId: event.id, reason: 'the milestone comment is oversized or truncated' }
      : { kind: 'none' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch {
    return mentionsRequestExact(body, binding)
      ? { kind: 'uncertain', eventId: event.id, reason: 'the milestone comment is malformed or truncated' }
      : { kind: 'none' };
  }
  if (!isRecord(parsed)) return { kind: 'none' };
  const exact = requestMilestoneEvent(event, binding, owningChatId);
  if (exact) return { kind: 'match', eventId: exact.eventId, text: exact.text };
  if (envelopeStructurallyComplete(parsed)) return { kind: 'none' };
  const uniqueMatch = (['questionId', 'turnId', 'requestTag'] as const)
    .some((key) => parsed[key] !== undefined && parsed[key] === binding[key]);
  if (uniqueMatch) {
    return { kind: 'uncertain', eventId: event.id, reason: 'the milestone comment names this exact request but is incomplete or invalid' };
  }
  const uniqueConflict = (['questionId', 'turnId', 'requestTag'] as const)
    .some((key) => parsed[key] !== undefined && parsed[key] !== binding[key]);
  if (!uniqueConflict) {
    const otherMatch = parsed.runId === binding.runId || parsed.itemUid === binding.itemUid;
    const otherConflict = (parsed.runId !== undefined && parsed.runId !== binding.runId)
      || (parsed.itemUid !== undefined && parsed.itemUid !== binding.itemUid);
    if (otherMatch && !otherConflict) {
      return { kind: 'uncertain', eventId: event.id, reason: 'the milestone comment matches this session or Item but is incomplete' };
    }
  }
  return { kind: 'none' };
}

/** Read every public page of an Item's event history (or every page after an
 * explicit cursor) with bounded completeness and consistency checks.
 *
 * - Cursors must be valid event ids, match the last event of the page and
 *   strictly advance; repeated or duplicate events fail closed.
 * - Ownership identity (uid, bot, owning chat) must stay stable across pages.
 * - A reported `lastEventId` is the Item's monotonic latest event: it may grow
 *   across pages but must never decrease or be dropped, and the combined read
 *   must reach the final reported latest (or, for an empty after-cursor read,
 *   be at or behind the requested watermark).
 * - `lastEventId` is required once the read implies a real Item history (any
 *   returned event, any followed `nextCursor` or an explicit after cursor);
 *   only a genuine first empty/no-cursor/no-known-latest read may omit it.
 * - A full read must start at the `made` event. */
export async function readItemHistory(
  readPage: ItemPageReader,
  binding: CoordinatorItemBinding,
  options: { after?: string } = {},
): Promise<ItemSnapshot> {
  const fromStart = options.after === undefined;
  const pages: ItemSnapshot[] = [];
  const seen = new Set<string>();
  let cursor = options.after;
  let total = 0;
  let firstChatId: string | undefined;
  let knownLatest: string | undefined;
  for (let pageIndex = 0; ; pageIndex += 1) {
    if (pageIndex >= MAX_ITEM_EVENT_PAGES) {
      throw new BridgeError(ErrorCodes.read_failed,
        `Item event history exceeds the bounded complete-read limit (${MAX_ITEM_EVENT_PAGES} pages)`);
    }
    const page = await readPage(cursor);
    verifyItemOwner(page, binding);
    if (pageIndex === 0) {
      firstChatId = page.chatId;
    } else if (page.chatId !== firstChatId) {
      throw new BridgeError(ErrorCodes.read_failed,
        'the public Item record changed its responsible conversation during the paginated read');
    }
    if (page.lastEventId !== undefined) {
      if (knownLatest !== undefined && eventOrder(page.lastEventId) < eventOrder(knownLatest)) {
        throw new BridgeError(ErrorCodes.read_failed,
          'the public Item reported a decreasing latest event during the paginated read');
      }
      knownLatest = page.lastEventId;
    } else if (knownLatest !== undefined) {
      throw new BridgeError(ErrorCodes.read_failed,
        'the public Item history dropped its reported latest event on a later page');
    }
    let previous: string | undefined;
    for (const event of page.events) {
      if (previous !== undefined && eventOrder(event.id) <= eventOrder(previous)) {
        throw new BridgeError(ErrorCodes.read_failed, 'public Item events are not in ascending order');
      }
      if (pageIndex > 0 && cursor !== undefined && eventOrder(event.id) <= eventOrder(cursor)) {
        throw new BridgeError(ErrorCodes.read_failed, 'public Item pagination returned an event at or before its cursor');
      }
      if (seen.has(event.id)) {
        throw new BridgeError(ErrorCodes.read_failed, 'public Item pagination repeated an event');
      }
      seen.add(event.id);
      previous = event.id;
    }
    total += page.events.length;
    if (total > MAX_ITEM_EVENTS) {
      throw new BridgeError(ErrorCodes.read_failed,
        `Item event history exceeds the bounded complete-read limit (${MAX_ITEM_EVENTS} events)`);
    }
    pages.push(page);
    if (page.nextCursor === undefined) break;
    const last = page.events[page.events.length - 1];
    if (!last || page.nextCursor !== last.id) {
      throw new BridgeError(ErrorCodes.read_failed,
        'public Item nextCursor does not match the last event returned for the page');
    }
    if (cursor !== undefined && eventOrder(page.nextCursor) <= eventOrder(cursor)) {
      throw new BridgeError(ErrorCodes.read_failed, 'public Item nextCursor did not advance');
    }
    cursor = page.nextCursor;
  }
  const lastPage = pages[pages.length - 1]!;
  const events = pages.flatMap((page) => page.events);
  const latest = events[events.length - 1];
  const followedCursor = pages.length > 1;
  if (knownLatest === undefined) {
    // Only a genuine first empty read with no cursor and no known latest may
    // be complete without the Item's latest-event metadata.
    if (events.length > 0 || followedCursor || options.after !== undefined) {
      throw new BridgeError(ErrorCodes.read_failed,
        'the public Item history does not report its latest event; refusing a partial read as complete');
    }
  } else if (events.length === 0) {
    // An empty page can only be complete when the known latest is at or behind
    // the requested watermark (nothing newer exists).
    if (options.after === undefined || eventOrder(knownLatest) > eventOrder(options.after)) {
      throw new BridgeError(ErrorCodes.read_failed,
        'the public Item reports a latest event that is not in its history');
    }
  } else if (eventOrder(latest!.id) !== eventOrder(knownLatest)) {
    throw new BridgeError(ErrorCodes.read_failed,
      'the public Item history does not reach its reported latest event');
  }
  if (fromStart && events.length > 0 && events[0]!.kind !== 'made') {
    throw new BridgeError(ErrorCodes.read_failed,
      'the public Item history does not start at the Item creation event');
  }
  return { ...lastPage, events };
}

export type PriorRequestMilestone =
  | { status: 'none' }
  | { status: 'match'; eventId: string }
  | { status: 'uncertain'; eventId: string; reason: string };

/** Deterministic duplicate-dispatch fence for a cross-conversation bind.
 *
 * Before the bridge creates its first structured handoff, a complete public
 * Item history that already records a pass for this exact source request
 * means the work was attempted outside the bridge (for example a native
 * chat-to-chat handoff). A match is evidence to refuse a second dispatch,
 * never proof of success. The snapshot must be a complete history: an
 * unconsumed cursor, missing creation event, or mismatch with the reported
 * latest event fails closed. */
export function findPriorRequestMilestone(
  snapshot: ItemSnapshot, binding: CoordinatorItemBinding,
): PriorRequestMilestone {
  verifyItemOwner(snapshot, binding);
  if (snapshot.nextCursor !== undefined) {
    throw new BridgeError(ErrorCodes.read_failed,
      'Item event history is not complete; refusing to dispatch a handoff without complete coverage');
  }
  const events = sortedEvents(snapshot.events);
  if (events.length === 0) {
    if (snapshot.lastEventId !== undefined) {
      throw new BridgeError(ErrorCodes.read_failed,
        'Item reports a latest event but returned no history; refusing to dispatch a handoff');
    }
    return { status: 'none' };
  }
  if (events[0]!.kind !== 'made') {
    throw new BridgeError(ErrorCodes.read_failed,
      'Item event history does not include the Item creation event; refusing to dispatch a handoff without complete coverage');
  }
  const latest = events[events.length - 1]!;
  if (snapshot.lastEventId !== undefined && eventOrder(latest.id) !== eventOrder(snapshot.lastEventId)) {
    throw new BridgeError(ErrorCodes.read_failed,
      'Item event history does not include the latest public event; refusing to dispatch a handoff without complete coverage');
  }
  let uncertain: { eventId: string; reason: string } | undefined;
  for (const e of events) {
    const classified = classifyRequestMilestone(e, binding, snapshot.chatId);
    if (classified.kind === 'match') return { status: 'match', eventId: classified.eventId };
    if (classified.kind === 'uncertain' && !uncertain) uncertain = { eventId: classified.eventId, reason: classified.reason };
  }
  return uncertain ? { status: 'uncertain', ...uncertain } : { status: 'none' };
}

export function formatCoordinatorItem(
  protocol: BotChatTurnProtocol, botName: string, options?: { sourceScoped?: boolean },
): string {
  const sourceScoped = options?.sourceScoped === true;
  const bind = JSON.stringify({ schema: COORDINATOR_ITEM_SCHEMA, kind: 'bind', ...protocol,
    questionId: '<original-question-id>', botName, botId: '<actual-owner-bot-UUID>',
    itemUid: '<selected-Item-UID>', afterEventId: '<last-event-read>' });
  const milestone = JSON.stringify({ runId: protocol.runId, questionId: '<original-question-id>', turnId: protocol.turnId,
    generation: protocol.generation, requestTag: protocol.requestTag, botId: '<actual-owner-bot-UUID>',
    itemUid: '<selected-Item-UID>', text: '<short-public-completed-work-or-blocker>' });
  return [
    `<botmux_coordinator_item schema="${COORDINATOR_ITEM_SCHEMA}">`,
    'After you have read/chosen or created the real Item, bind it to THIS original question before dispatching substantial work. No Item is required for a short answer.',
    'Read `orca bot item show <Item UID> --json`. Use its actual item.uid, owner.botId, owner.name and latest observed event ID. Do not guess from a title, Item number, or a shared chat. Bind only an Item owned by the configured Bot and safe to name to this source.',
    ...(sourceScoped ? [
      'If the selected Item\'s owning chat (`item.chat.id`) is this conversation, continue the Item here: record milestones on that Item and send exactly one native formal reply to the original question.',
      'If the owning chat is a different conversation, send ONLY this bind (with `afterEventId` = the latest event id you read before any work) and wait for the bridge\'s `<botmux_source_handoff>`: do not send a native chat-to-chat handoff or `orca orchestration send`/handoff to that chat, do not write milestones on the Item yourself, and do not send your own final reply to the original question. The bridge hands the request to the owning coordinator and relays its reply as the final.',
      'Do not bind after a native handoff or after a same-request milestone already exists; the bridge refuses a duplicate dispatch.',
    ] : []),
    'Fill the placeholders in this JSON using the public record and original question ID; preserve all other fields, including requestTag:',
    bind,
    `Send it with "\${ORCA_CLI_COMMAND:-orca}" orchestration send --to ${shellQuote(`run:${protocol.runId}`)} --run ${shellQuote(protocol.runId)} --type status --thread-id "$QUESTION_ID" --subject '${ITEM_BIND_SUBJECT}' --payload "$BIND_JSON" --body 'Item selected'. Use your own chat identity; never borrow another Bot or owner identity.`,
    sourceScoped
      ? 'When this conversation owns the Item (the same-chat case above), record short milestones on that same actual Item with `orca bot item comment <Item UID> --text "$MILESTONE"`; MILESTONE is this exact prefix plus the completed JSON, on one line:'
      : 'Then record short milestones on that same actual Item with `orca bot item comment <Item UID> --text "$MILESTONE"`; MILESTONE is this exact prefix plus the completed JSON, on one line:',
    `${ITEM_MILESTONE_PREFIX}${milestone}`,
    'Only the text field is published. It must be <=240 characters of public completed work or a real blocker, with no raw commands/results, secrets, private reasoning, or other source content. Other comments are not displayed.',
    'Pass these exact source fields and the actual Item UID to the responsible executor. Have the authorized Bot record its verified milestones on the Item; do not impersonate a Bot to post. Follow native permissions when the responsible chat differs.',
    sourceScoped
      ? 'No event means no new milestone. Do not manufacture updates, create a second Item for a follow-up, or close the Item. When this conversation owns the Item, still send exactly one native formal reply to the original question; when another conversation owns it, do not send your own final because the bridge relays that owner\'s reply as the final.'
      : 'No event means no new milestone. Do not manufacture updates, create a second Item for a follow-up, or close the Item. Still send exactly one native formal reply to the original question.',
    '</botmux_coordinator_item>',
  ].join('\n');
}
