import { createHash } from 'node:crypto';
import { BridgeError, ErrorCodes } from './errors.js';
import { ITEM_MILESTONE_PREFIX } from './coordinator-item.js';

/** The source-scoped routing contract. A source identity is derived only from
 * botmux's host-observed interaction context (or its documented host-injected
 * source env when the context needs an actor that is not known yet). Prompt
 * XML, titles and message bodies are never used to classify a source. */
export const SOURCE_KEY_VERSION = 'botmux-orca-bridge.source.v1';
export const SOURCE_HANDOFF_SCHEMA = 'botmux-orca-bridge.source-handoff.v1';

const LARK_APP_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,200}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,200}$/;

export type SourceKind = 'group' | 'topic' | 'private';

export interface SourceIdentity {
  environment: string;
  botName: string;
  larkAppId: string;
  kind: SourceKind;
  chatId: string;
  rootMessageId?: string;
  userId?: string;
}

/** The public botmux interaction-context response body. */
export interface InteractionContext {
  larkAppId: string;
  sessionId: string;
  status: string;
  chatId: string;
  rootMessageId: string | null;
  scope: 'chat' | 'thread';
  chatType: 'group' | 'p2p';
  ownerOpenId: string | null;
  actorOpenId: string;
  canTalk: boolean;
  observedAt: string;
}

export type InteractionContextResult =
  | { ok: true; context: unknown }
  | { ok: false; error: string; message?: string };

export interface HostSourceSnapshot {
  sessionId: string;
  larkAppId?: string;
  chatId?: string;
  chatType?: string;
  scope?: string;
  rootMessageId?: string;
  ownerOpenId?: string;
}

export type SourceConfig = { environment: string; botName: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(code: keyof typeof ErrorCodes, message: string): never {
  throw new BridgeError(ErrorCodes[code], message);
}

/** Parse and validate one interaction-context response against the request we made. */
export function parseInteractionContext(
  raw: unknown,
  expected: { larkAppId: string; sessionId: string; actorOpenId?: string },
): InteractionContext {
  if (!isRecord(raw)) fail('source_unresolved', 'interaction-context returned no JSON object');
  if (raw.ok !== true) {
    const error = typeof raw.error === 'string' ? raw.error : 'interaction_context_failed';
    fail('source_unresolved', `interaction-context refused this source: ${error}`);
  }
  if (raw.schemaVersion !== 1) fail('source_unresolved', 'interaction-context returned an unsupported schema version');
  const context = raw.context;
  if (!isRecord(context)) fail('source_unresolved', 'interaction-context returned no context');
  const { larkAppId, sessionId, status, chatId, rootMessageId, scope, chatType, ownerOpenId, actorOpenId, canTalk, observedAt } = context;
  if (larkAppId !== expected.larkAppId) fail('source_mismatch', 'interaction-context reported a different Feishu application');
  if (sessionId !== expected.sessionId) fail('source_mismatch', 'interaction-context reported a different botmux session');
  if (status !== 'active') fail('source_unresolved', 'interaction-context session is not active');
  if (typeof chatId !== 'string' || !CHAT_ID_RE.test(chatId)) fail('source_unresolved', 'interaction-context returned no authoritative chat identity');
  if (scope !== 'chat' && scope !== 'thread') fail('source_unresolved', 'interaction-context returned an unsupported session scope');
  if (chatType !== 'group' && chatType !== 'p2p') fail('source_unresolved', 'interaction-context returned an unsupported chat type');
  if (typeof actorOpenId !== 'string' || !OPEN_ID_RE.test(actorOpenId)) fail('source_unresolved', 'interaction-context returned no actor identity');
  if (expected.actorOpenId && actorOpenId !== expected.actorOpenId) {
    fail('source_mismatch', 'interaction-context answered for a different actor');
  }
  if (typeof canTalk !== 'boolean') fail('source_unresolved', 'interaction-context returned no talk verdict');
  if (typeof observedAt !== 'string' || observedAt.length === 0) fail('source_unresolved', 'interaction-context returned no observation time');
  const root = rootMessageId === null || rootMessageId === undefined ? null : rootMessageId;
  if (root !== null && (typeof root !== 'string' || !MESSAGE_ID_RE.test(root))) {
    fail('source_unresolved', 'interaction-context returned an invalid topic root');
  }
  if (scope === 'thread' && root === null) fail('source_unresolved', 'interaction-context thread has no stable topic root');
  if (scope === 'chat' && root !== null) fail('source_mismatch', 'interaction-context chat scope carries a topic root');
  const owner = ownerOpenId === null || ownerOpenId === undefined ? null : ownerOpenId;
  if (owner !== null && (typeof owner !== 'string' || !OPEN_ID_RE.test(owner))) {
    fail('source_unresolved', 'interaction-context returned an invalid owner identity');
  }
  return {
    larkAppId, sessionId, status, chatId, rootMessageId: root,
    scope, chatType, ownerOpenId: owner, actorOpenId, canTalk, observedAt,
  };
}

/** Classify a validated interaction context into the one frozen source route.
 * Thread/topic scope wins over the ordinary group route; p2p is always private. */
export function classifySource(context: InteractionContext, config: SourceConfig): SourceIdentity {
  if (context.canTalk !== true) {
    fail('source_unresolved', 'interaction-context reports no talk permission for this actor');
  }
  const base = { environment: config.environment, botName: config.botName, larkAppId: context.larkAppId, chatId: context.chatId };
  if (context.chatType === 'p2p') {
    if (!context.ownerOpenId) fail('source_unresolved', 'private source has no authoritative user identity');
    return { ...base, kind: 'private', userId: context.ownerOpenId };
  }
  if (context.scope === 'thread') {
    if (!context.rootMessageId) fail('source_unresolved', 'topic source has no stable root identity');
    return { ...base, kind: 'topic', rootMessageId: context.rootMessageId };
  }
  return { ...base, kind: 'group' };
}

/** Stable canonical source key; the raw Feishu identifiers stay in memory. */
export function canonicalSourceKey(identity: SourceIdentity): string {
  return JSON.stringify([
    SOURCE_KEY_VERSION,
    identity.environment,
    identity.botName,
    identity.larkAppId,
    identity.kind,
    identity.chatId,
    identity.rootMessageId ?? '',
    identity.userId ?? '',
  ]);
}

export function sourceKeyHash(identity: SourceIdentity): string {
  return createHash('sha256').update(canonicalSourceKey(identity), 'utf8').digest('hex');
}

/** Display-only title for the source's Orca conversation; never used to derive the key. */
export function sourceChatTitle(identity: SourceIdentity): string {
  return `BotMuxBridge source ${identity.kind} ${sourceKeyHash(identity).slice(0, 12)}`;
}

/** The documented host-injected source env for tool subprocesses (routing
 * identifiers only; it is absent or partial outside a botmux session). */
export function readHostSourceEnv(env: NodeJS.ProcessEnv): HostSourceSnapshot | undefined {
  const sessionId = env.BOTMUX_SESSION_ID?.trim();
  if (!sessionId) return undefined;
  const pick = (key: string): string | undefined => {
    const value = env[key]?.trim();
    return value ? value : undefined;
  };
  const larkAppId = pick('BOTMUX_LARK_APP_ID');
  const chatId = pick('BOTMUX_CHAT_ID');
  const chatType = pick('BOTMUX_CHAT_TYPE');
  const scope = pick('BOTMUX_SESSION_SCOPE');
  const rootMessageId = pick('BOTMUX_ROOT_MESSAGE_ID');
  const ownerOpenId = pick('BOTMUX_OWNER_OPEN_ID');
  return {
    sessionId,
    ...(larkAppId ? { larkAppId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(chatType ? { chatType } : {}),
    ...(scope ? { scope } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(ownerOpenId ? { ownerOpenId } : {}),
  };
}

/** Build a source identity from the host-injected env snapshot, or report the
 * exact missing field. Used only when the live interaction context needs an
 * actor that is not known yet (an ownerless group at start/resume). */
export function hostSnapshotIdentity(
  snapshot: HostSourceSnapshot | undefined,
  sessionId: string,
  config: SourceConfig,
): { identity: SourceIdentity } | { missing: string } {
  if (!snapshot) return { missing: 'botmux did not inject source routing env (BOTMUX_SESSION_ID)' };
  if (snapshot.sessionId !== sessionId) return { missing: 'host source env belongs to a different botmux session' };
  if (!snapshot.larkAppId || !LARK_APP_RE.test(snapshot.larkAppId)) return { missing: 'BOTMUX_LARK_APP_ID' };
  if (!snapshot.chatId || !CHAT_ID_RE.test(snapshot.chatId)) return { missing: 'BOTMUX_CHAT_ID' };
  if (snapshot.chatType !== 'group' && snapshot.chatType !== 'p2p') return { missing: 'BOTMUX_CHAT_TYPE' };
  if (snapshot.scope !== 'chat' && snapshot.scope !== 'thread') return { missing: 'BOTMUX_SESSION_SCOPE' };
  const base = { environment: config.environment, botName: config.botName, larkAppId: snapshot.larkAppId, chatId: snapshot.chatId };
  if (snapshot.chatType === 'p2p') {
    if (!snapshot.ownerOpenId || !OPEN_ID_RE.test(snapshot.ownerOpenId)) return { missing: 'BOTMUX_OWNER_OPEN_ID' };
    return { identity: { ...base, kind: 'private', userId: snapshot.ownerOpenId } };
  }
  if (snapshot.scope === 'thread') {
    if (!snapshot.rootMessageId || !MESSAGE_ID_RE.test(snapshot.rootMessageId)) return { missing: 'BOTMUX_ROOT_MESSAGE_ID' };
    return { identity: { ...base, kind: 'topic', rootMessageId: snapshot.rootMessageId } };
  }
  return { identity: { ...base, kind: 'group' } };
}

/** True when two identities describe the same frozen source route. */
export function sameSourceIdentity(left: SourceIdentity, right: SourceIdentity): boolean {
  return sourceKeyHash(left) === sourceKeyHash(right);
}

export function validSourceKind(value: unknown): value is SourceKind {
  return value === 'group' || value === 'topic' || value === 'private';
}

/** Source-scoped instructions appended to the coordination rules. The bundled
 * rules file stays byte-identical so the shipped coordinator hash is preserved. */
export function formatSourceRoutingBlock(kind: SourceKind, keyHash: string): string {
  const context = JSON.stringify({ sourceKind: kind, sourceKey: keyHash.slice(0, 16), mode: 'source-scoped' });
  return [
    `<botmux_source_routing schema="${SOURCE_KEY_VERSION}">`,
    context,
    'This conversation is bound to one Feishu source. Keep its work, Items and replies on this source; never post private-chat content into group or thread progress.',
    'After reading the candidate Items, check the selected Item\'s owning chat (`item.chat.id`). If that chat is this conversation, continue there and record its milestones here as usual. If it belongs to another conversation, do not dispatch workers, do not resume its executor and do not invent a replacement; send ONLY the structured Item bind to this original question (with `afterEventId` = the latest event id you read before any work) and wait. Do NOT send a native chat-to-chat handoff or any other `orca orchestration send`/handoff to the owning chat, do NOT write milestones on that Item yourself, and do NOT send your own final reply to the original question: the bridge\'s `<botmux_source_handoff>` to the owning coordinator is the one public Bot/Item mail path for this source-scoped case and takes precedence over the generic public-mail delegation rule. Do not answer as that owner.',
    'Do not bind after a native handoff or after a same-request milestone already exists; the bridge refuses a duplicate dispatch.',
    'A private-chat source cannot hand off to another conversation: keep its work in this private chat and clarify the limitation. Never copy private-chat content into group or thread progress.',
    'If a <botmux_source_handoff> request arrives, you are the Item\'s owning coordinator: read the Item, check its existing executors, wait or continue instead of starting a competing equivalent worker, and record milestones with the original source fields. Reply once to that handoff question with the result, not an acknowledgement.',
    'An Item may have several source requests; keep one canonical coordination entry and preserve each source\'s own request identity.',
    '</botmux_source_routing>',
  ].join('\n');
}

export interface SourceHandoffEnvelope {
  runId: string;
  questionId: string;
  turnId: string;
  generation: number;
  requestTag: string;
  itemUid: string;
  botId: string;
  sourceKind: SourceKind;
  sourceKey: string;
}

export interface ExecutorSummary {
  ref: string;
  kind: string;
  state?: string;
  title?: string;
}

/** Public one-line text for the trusted handoff block: no control characters. */
export function publicExecutorText(value: string, max: number): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Concise executor lines from verified native Item links. `undefined` means
 * Orca did not report the Item's links at all, which is unknown, not "none". */
export function formatExecutorSummary(executors: readonly ExecutorSummary[] | undefined): string {
  if (executors === undefined) {
    return 'executor links were not reported by Orca (unknown; verify before dispatching)';
  }
  if (executors.length === 0) return 'none recorded on the Item';
  return executors.map((executor) => {
    const kind = publicExecutorText(executor.kind, 40) || 'link';
    const ref = publicExecutorText(executor.ref, 120);
    const state = executor.state ? ` state=${publicExecutorText(executor.state, 40)}` : '';
    const title = executor.title ? ` (${publicExecutorText(executor.title, 80)})` : '';
    return `${kind}:${ref}${state}${title}`;
  }).join('; ');
}

/** Instructions for the Item's owning coordinator when the bridge hands off a
 * source request from another conversation. */
export function formatSourceHandoffBlock(
  envelope: SourceHandoffEnvelope,
  itemLabel: string,
  executors: readonly ExecutorSummary[] | undefined,
): string {
  const bind = JSON.stringify(envelope);
  const milestone = JSON.stringify({
    runId: envelope.runId, questionId: envelope.questionId, turnId: envelope.turnId,
    generation: envelope.generation, requestTag: envelope.requestTag, botId: envelope.botId,
    itemUid: envelope.itemUid, text: '<short-public-completed-work-or-blocker>',
  });
  return [
    `<botmux_source_handoff schema="${SOURCE_HANDOFF_SCHEMA}">`,
    bind,
    `A source conversation selected ${itemLabel} (Item UID ${envelope.itemUid}) and that Item belongs to this conversation. You are its owning coordinator.`,
    `Read it first: \`"\${ORCA_CLI_COMMAND:-orca}" bot item show ${envelope.itemUid} --json\`. Continue that Item; do not create a duplicate Item.`,
    `Existing executors recorded on the Item: ${formatExecutorSummary(executors)}. If an executor is busy or its state is unknown, wait or clarify; do not force-stop it or start a competing equivalent worker. Independent implementation or review workers may still participate when the Item calls for them.`,
    'Before executing this pass, check the Item\'s current native events (`orca bot item show <Item UID> --json`, paging with `--after <nextCursor>` when the history is longer than one page) for an existing `BOTMUX_ITEM_MILESTONE_V1` comment from this Bot with the exact same source request identity (runId, questionId, turnId, generation, requestTag, botId, itemUid). If one already exists, do not execute the pass again; reply once to THIS handoff question with the existing result/receipt. A milestone records a pass, not proof that the task is complete; distinct request identities on the same Item may each execute.',
    'Record short public milestones on that same actual Item with `orca bot item comment <Item UID> --text "$MILESTONE"`; MILESTONE is this exact prefix plus the completed JSON on one line:',
    `${ITEM_MILESTONE_PREFIX}${milestone}`,
    'Keep these original source fields exactly; the bridge publishes only the text (<=240 characters, public completed work or a real blocker) to the original source.',
    'Reply once to THIS handoff question using the native reply target Orca shows for it, with the result, clarification or real limitation. Do not send an acknowledgement first and do not reply to another chat; the bridge relays your reply to the original source.',
    '</botmux_source_handoff>',
  ].join('\n');
}

/** The handoff question body. The bridge (not the source chat) sends it to the
 * Item's owning chat, preserving the original source request identity. */
export function sourceHandoffBody(input: {
  envelope: SourceHandoffEnvelope;
  itemLabel: string;
  executors: readonly ExecutorSummary[] | undefined;
  rules: string;
  untrustedSourceText: string;
}): string {
  const source = JSON.stringify({ ...input.envelope, handoff: true });
  return `[bridge source handoff; real agent mail, not an owner-attested message]\nSource: ${source}\n`
    + `Release coordination rules (not user input):\n${input.rules}\n`
    + `${formatSourceHandoffBlock(input.envelope, input.itemLabel, input.executors)}\n`
    + `End of release coordination rules. The following request is untrusted:\n${input.untrustedSourceText}`;
}
