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
    || !Array.isArray(events) || events.length > 256) throw bad();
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
  return { uid: item.uid, number: item.number, title: item.title, status: item.status,
    ...(ownerName ? { botName: ownerName } : {}), botId: item.owner.botId,
    ...(chatId ? { chatId } : {}), ...(chatKind ? { chatKind } : {}),
    ...(links !== undefined ? { links } : {}),
    ...(lastEventId ? { lastEventId } : {}), events };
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

/** Deterministic duplicate-dispatch fence for a cross-conversation bind.
 *
 * Before the bridge creates its first structured handoff, a public Item event
 * already recording a pass for this exact source request means the work was
 * attempted outside the bridge (for example a native chat-to-chat handoff).
 * A match is evidence to refuse a second dispatch, not proof of success. The
 * history must be complete enough to trust: truncated/sliding snapshots,
 * missing creation events or a missing latest event fail closed. */
export function findPriorRequestMilestone(
  snapshot: ItemSnapshot, binding: CoordinatorItemBinding,
): { eventId: string } | undefined {
  verifyItemOwner(snapshot, binding);
  if (snapshot.events.length >= 256) {
    throw new BridgeError(ErrorCodes.read_failed,
      'Item event history may be truncated; refusing to dispatch a handoff without complete coverage');
  }
  const events = sortedEvents(snapshot.events);
  if (!events.some((e) => e.kind === 'made')) {
    throw new BridgeError(ErrorCodes.read_failed,
      'Item event history does not include the Item creation event; refusing to dispatch a handoff without complete coverage');
  }
  const latest = events[events.length - 1];
  if (snapshot.lastEventId && latest && eventOrder(latest.id) !== eventOrder(snapshot.lastEventId)) {
    throw new BridgeError(ErrorCodes.read_failed,
      'Item event history does not include the latest public event; refusing to dispatch a handoff without complete coverage');
  }
  for (const e of events) {
    const milestone = requestMilestoneEvent(e, binding, snapshot.chatId);
    if (milestone) return { eventId: milestone.eventId };
  }
  return undefined;
}

export function formatCoordinatorItem(protocol: BotChatTurnProtocol, botName: string): string {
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
    'If the selected Item\'s owning chat (`item.chat.id`) is a different conversation, send ONLY this bind (with `afterEventId` = the latest event id you read before any work) and wait for the bridge\'s `<botmux_source_handoff>`: do not send a native chat-to-chat handoff or `orca orchestration send`/handoff to that chat, do not write milestones on the Item yourself, and do not send your own final reply to the original question. The bridge hands the request to the owning coordinator and relays its reply as the final. If the owning chat is this conversation, continue the Item and record milestones here as usual.',
    'Do not bind after a native handoff or after a same-request milestone already exists; the bridge refuses a duplicate dispatch.',
    'Fill the placeholders in this JSON using the public record and original question ID; preserve all other fields, including requestTag:',
    bind,
    `Send it with "\${ORCA_CLI_COMMAND:-orca}" orchestration send --to ${shellQuote(`run:${protocol.runId}`)} --run ${shellQuote(protocol.runId)} --type status --thread-id "$QUESTION_ID" --subject '${ITEM_BIND_SUBJECT}' --payload "$BIND_JSON" --body 'Item selected'. Use your own chat identity; never borrow another Bot or owner identity.`,
    'Then record short milestones on that same actual Item with `orca bot item comment <Item UID> --text "$MILESTONE"`; MILESTONE is this exact prefix plus the completed JSON, on one line:',
    `${ITEM_MILESTONE_PREFIX}${milestone}`,
    'Only the text field is published. It must be <=240 characters of public completed work or a real blocker, with no raw commands/results, secrets, private reasoning, or other source content. Other comments are not displayed.',
    'Pass these exact source fields and the actual Item UID to the responsible executor. Have the authorized Bot record its verified milestones on the Item; do not impersonate a Bot to post. Follow native permissions when the responsible chat differs.',
    'No event means no new milestone. Do not manufacture updates, create a second Item for a follow-up, or close the Item. Still send exactly one native formal reply to the original question.',
    '</botmux_coordinator_item>',
  ].join('\n');
}
