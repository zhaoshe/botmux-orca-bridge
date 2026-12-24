import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BridgeError, ErrorCodes } from '../errors.js';
import { CHAT_UUID, type CoordinatorRoute, type Surface, type Target, type WorktreeMode } from '../config.js';
import { validItemBinding, type CoordinatorItemBinding } from '../coordinator-item.js';
import { validCoordinatorDisplay, type CoordinatorDisplayEntry } from '../coordinator-display.js';
import { validSourceKind, type SourceKind } from '../source-routing.js';

export type TurnPhase = 'ack' | 'sending' | 'waiting' | 'reading';

/** Frozen ingress classification for a source-scoped conversation. Raw Feishu
 * identifiers are not persisted; only the canonical key hash and route kind. */
export interface SourceScopedState {
  root: string;
  rulesHash: string;
  keyHash: string;
  kind: SourceKind;
  title: string;
  confirmedBy: 'interaction-context' | 'host-env';
  titlePending?: true;
}

/** A bridge-sent handoff of a source request to the Item's owning conversation. */
export interface SourceHandoffState {
  targetChatId: string;
  itemUid: string;
  subject: string;
  messageId?: string;
  retryRequestId?: string;
  /** `unresolved` means the send outcome is unknown and cannot be reconciled. */
  phase: 'prepared' | 'sending' | 'waiting' | 'unresolved';
}

export interface CoordinatorRequestEntry {
  turnId: string;
  messageId: string;
  contentHash: string;
  displayText: string;
  /** Present when the bridge handed this source request to another conversation. */
  handoff?: { chatId: string; subject: string; messageId: string };
}

export interface LastTurn {
  turnId: string;
  requestId?: string;
  retryRequestId?: string;
  messageId?: string;
  /** Per-turn nonce for the structured bot-chat progress/final protocol. */
  requestTag?: string;
  /** Present on protocol-v1 bot-chat turns; absent on pre-protocol turns. */
  protocolVersion?: 1;
  /** Persisted before reporting progress so retries never replay displayed updates. */
  coordinatorProgressHashes?: string[];
  coordinatorItem?: CoordinatorItemBinding;
  coordinatorDisplay?: CoordinatorDisplayEntry[];
  coordinatorDispatchAttempt?: number;
  sourceHandoff?: SourceHandoffState;
  phase: TurnPhase;
  contentHash: string;
  attempts: number;
  startedAt: string;
}

export type SessionStatus = 'starting' | 'ready' | 'busy' | 'closed' | 'detached';

/** Everything the provider needs to reattach. Coordinator state keeps capped source-local request text. */
export interface SessionState {
  version: 1;
  botmuxSessionId: string;
  cwd: string;
  target: Target;
  botName?: string;
  botLarkAppId?: string;
  coordinator?: CoordinatorRoute;
  sourceScoped?: SourceScopedState;
  coordinatorChatId?: string;
  coordinatorTitlePending?: true;
  coordinatorRequests?: CoordinatorRequestEntry[];
  runId?: string;
  runCreateRetryId?: string;
  chatId?: string;
  chatTitle?: string;
  openingMessageId?: string;
  openingRetryRequestId?: string;
  openingAttempts?: number;
  repoId?: string;
  repoKind?: 'git' | 'folder';
  worktreeMode: WorktreeMode;
  worktreeId?: string;
  worktreePath?: string;
  branch?: string;
  remoteSessionId?: string;
  agent: string;
  surface: Surface;
  actualSurface?: Surface;
  orcaSessionId?: string;
  orcaTerminalHandle?: string;
  generation: number;
  /** Last published terminal_screen sequence; keeps snapshots monotonic across restarts. */
  lastScreenSequence?: number;
  launchOperationId?: string;
  launchAttempts: number;
  status: SessionStatus;
  controlOnly?: boolean;
  remoteGone?: boolean;
  lastTurn?: LastTurn;
  updatedAt: string;
}

export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

function fileNameFor(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
  const digest = createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 12);
  return `${safe}-${digest}.json`;
}

/** One JSON file per botmux session, written atomically with owner-only permissions. */
export class StateStore {
  constructor(private readonly dir: string) {}

  init(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  path(sessionId: string): string {
    return join(this.dir, fileNameFor(sessionId));
  }

  load(sessionId: string): SessionState | undefined {
    let text: string;
    try {
      text = readFileSync(this.path(sessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new BridgeError(ErrorCodes.state_corrupt, `cannot read state for session: ${(error as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new BridgeError(ErrorCodes.state_corrupt, `state file is not valid JSON: ${(error as Error).message}`);
    }
    return validateState(parsed);
  }

  save(state: SessionState): void {
    this.init();
    const target = this.path(state.botmuxSessionId);
    const temp = `${target}.${process.pid}.tmp`;
    const payload = `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`;
    writeFileSync(temp, payload, { mode: 0o600 });
    renameSync(temp, target);
  }

  delete(sessionId: string): void {
    rmSync(this.path(sessionId), { force: true });
  }
}

function validateState(value: unknown): SessionState {
  if (typeof value !== 'object' || value === null) {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state is not an object');
  }
  const raw = value as Record<string, unknown>;
  const stringField = (key: string): string | undefined => (typeof raw[key] === 'string' && (raw[key] as string).length > 0 ? (raw[key] as string) : undefined);
  const botmuxSessionId = stringField('botmuxSessionId');
  const cwd = stringField('cwd');
  const agent = stringField('agent');
  if (raw.version !== 1 || !botmuxSessionId || !cwd || !agent) {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state is missing required fields');
  }
  const target = raw.target === undefined ? 'agent' : raw.target;
  if (target !== 'agent' && target !== 'bot-chat') {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state has an invalid target');
  }
  const botName = stringField('botName');
  if (target === 'bot-chat' && !botName) {
    throw new BridgeError(ErrorCodes.state_corrupt, 'bot-chat state is missing botName');
  }
  if (raw.worktreeMode !== 'per-session' && raw.worktreeMode !== 'existing' && raw.worktreeMode !== 'child') {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state has an invalid worktreeMode');
  }
  if (raw.surface !== 'chat' && raw.surface !== 'terminal') {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state has an invalid surface');
  }
  if (!Number.isSafeInteger(raw.generation) || Number(raw.generation) < 1) {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state has an invalid generation');
  }
  const status = raw.status;
  if (status !== 'starting' && status !== 'ready' && status !== 'busy' && status !== 'closed' && status !== 'detached') {
    throw new BridgeError(ErrorCodes.state_corrupt, 'state has an invalid status');
  }
  const lastTurnRaw = raw.lastTurn;
  let lastTurn: LastTurn | undefined;
  if (lastTurnRaw !== undefined) {
    if (typeof lastTurnRaw !== 'object' || lastTurnRaw === null) throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn is invalid');
    const turn = lastTurnRaw as Record<string, unknown>;
    if (typeof turn.turnId !== 'string' || typeof turn.contentHash !== 'string' || typeof turn.startedAt !== 'string'
      || !Number.isSafeInteger(turn.attempts) || Number(turn.attempts) < 0) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn is invalid');
    }
    const phase = turn.phase;
    if (phase !== 'ack' && phase !== 'sending' && phase !== 'waiting' && phase !== 'reading') {
      throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn has an invalid phase');
    }
    const hashes = turn.coordinatorProgressHashes;
    if (hashes !== undefined && (!Array.isArray(hashes) || hashes.length > 32
      || hashes.some((hash) => typeof hash !== 'string' || !/^[a-f0-9]{32}$/.test(hash)))) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn has invalid coordinator progress receipts');
    }
    if (turn.coordinatorItem !== undefined && !validItemBinding(turn.coordinatorItem)) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn has invalid coordinator Item binding');
    }
    if (turn.coordinatorDisplay !== undefined && !validCoordinatorDisplay(turn.coordinatorDisplay)) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn has invalid public Item display receipts');
    }
    if (turn.coordinatorDispatchAttempt !== undefined
      && (!Number.isSafeInteger(turn.coordinatorDispatchAttempt) || Number(turn.coordinatorDispatchAttempt) < 0)) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn has invalid Item display dispatch attempt');
    }
    let sourceHandoff: SourceHandoffState | undefined;
    if (turn.sourceHandoff !== undefined) {
      const rawHandoff = turn.sourceHandoff as Record<string, unknown> | null;
      if (!rawHandoff || typeof rawHandoff.targetChatId !== 'string' || !CHAT_UUID.test(rawHandoff.targetChatId)
        || typeof rawHandoff.itemUid !== 'string' || !CHAT_UUID.test(rawHandoff.itemUid)
        || typeof rawHandoff.subject !== 'string' || rawHandoff.subject.length === 0
        || (rawHandoff.phase !== 'prepared' && rawHandoff.phase !== 'sending'
          && rawHandoff.phase !== 'waiting' && rawHandoff.phase !== 'unresolved')
        || (rawHandoff.messageId !== undefined && typeof rawHandoff.messageId !== 'string')
        || (rawHandoff.retryRequestId !== undefined && typeof rawHandoff.retryRequestId !== 'string')) {
        throw new BridgeError(ErrorCodes.state_corrupt, 'lastTurn has invalid source handoff state');
      }
      sourceHandoff = {
        targetChatId: rawHandoff.targetChatId,
        itemUid: rawHandoff.itemUid,
        subject: rawHandoff.subject,
        phase: rawHandoff.phase,
        ...(typeof rawHandoff.messageId === 'string' ? { messageId: rawHandoff.messageId } : {}),
        ...(typeof rawHandoff.retryRequestId === 'string' ? { retryRequestId: rawHandoff.retryRequestId } : {}),
      };
    }
    lastTurn = {
      turnId: turn.turnId,
      phase,
      contentHash: turn.contentHash,
      attempts: Number(turn.attempts),
      startedAt: turn.startedAt,
      ...(typeof turn.requestId === 'string' ? { requestId: turn.requestId } : {}),
      ...(typeof turn.retryRequestId === 'string' ? { retryRequestId: turn.retryRequestId } : {}),
      ...(typeof turn.messageId === 'string' ? { messageId: turn.messageId } : {}),
      ...(typeof turn.requestTag === 'string' && turn.requestTag.length > 0 ? { requestTag: turn.requestTag } : {}),
      ...(turn.protocolVersion === 1 ? { protocolVersion: 1 as const } : {}),
      ...(hashes !== undefined ? { coordinatorProgressHashes: hashes } : {}),
      ...(turn.coordinatorItem !== undefined ? { coordinatorItem: turn.coordinatorItem as CoordinatorItemBinding } : {}),
      ...(turn.coordinatorDisplay !== undefined ? { coordinatorDisplay: turn.coordinatorDisplay as CoordinatorDisplayEntry[] } : {}),
      ...(turn.coordinatorDispatchAttempt !== undefined ? { coordinatorDispatchAttempt: Number(turn.coordinatorDispatchAttempt) } : {}),
      ...(sourceHandoff ? { sourceHandoff } : {}),
    };
  }
  let openingAttempts: number | undefined;
  if (raw.openingAttempts !== undefined) {
    if (!Number.isSafeInteger(raw.openingAttempts) || Number(raw.openingAttempts) < 0) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'state has invalid openingAttempts');
    }
    openingAttempts = Number(raw.openingAttempts);
  }
  let lastScreenSequence: number | undefined;
  if (raw.lastScreenSequence !== undefined) {
    if (!Number.isSafeInteger(raw.lastScreenSequence) || Number(raw.lastScreenSequence) < 0) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'state has an invalid lastScreenSequence');
    }
    lastScreenSequence = Number(raw.lastScreenSequence);
  }
  const state: SessionState = {
    version: 1,
    botmuxSessionId,
    cwd,
    target,
    worktreeMode: raw.worktreeMode,
    agent,
    surface: raw.surface,
    generation: Number(raw.generation),
    launchAttempts: Number.isSafeInteger(raw.launchAttempts) ? Number(raw.launchAttempts) : 0,
    status,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
  };
  const optionalString = (key: string): void => {
    const value = stringField(key);
    if (value !== undefined) (state as unknown as Record<string, unknown>)[key] = value;
  };
  for (const key of [
    'botName', 'botLarkAppId', 'runId', 'runCreateRetryId', 'chatId', 'chatTitle', 'openingMessageId', 'openingRetryRequestId',
    'repoId', 'worktreeId', 'worktreePath', 'branch', 'remoteSessionId', 'orcaSessionId', 'orcaTerminalHandle', 'launchOperationId',
  ]) optionalString(key);
  if (openingAttempts !== undefined) state.openingAttempts = openingAttempts;
  if (raw.sourceScoped !== undefined) {
    const scoped = raw.sourceScoped as Record<string, unknown> | null;
    if (!scoped || target !== 'bot-chat' || typeof scoped.root !== 'string' || typeof scoped.rulesHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(scoped.rulesHash) || typeof scoped.keyHash !== 'string'
      || !/^[a-f0-9]{64}$/.test(scoped.keyHash) || !validSourceKind(scoped.kind)
      || typeof scoped.title !== 'string' || scoped.title.length === 0 || scoped.title.length > 200
      || (scoped.confirmedBy !== 'interaction-context' && scoped.confirmedBy !== 'host-env')) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'invalid source-scoped routing identity');
    }
    state.sourceScoped = {
      root: scoped.root,
      rulesHash: scoped.rulesHash,
      keyHash: scoped.keyHash,
      kind: scoped.kind,
      title: scoped.title,
      confirmedBy: scoped.confirmedBy,
      ...(scoped.titlePending === true ? { titlePending: true as const } : {}),
    };
  }
  if (raw.coordinator !== undefined) {
    const route = raw.coordinator as Record<string, unknown> | null;
    if (!route || target !== 'bot-chat' || typeof route.root !== 'string'
      || typeof route.rulesHash !== 'string' || !/^[a-f0-9]{64}$/.test(route.rulesHash)) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'invalid coordinator routing identity');
    }
    const { chatId, title, root, rulesHash } = route;
    if (typeof chatId === 'string' && CHAT_UUID.test(chatId) && title === undefined) {
      state.coordinator = { chatId, root, rulesHash };
    } else if (chatId === undefined && typeof title === 'string' && title.trim()) {
      state.coordinator = { title, root, rulesHash };
    } else {
      throw new BridgeError(ErrorCodes.state_corrupt, 'invalid coordinator chat selector');
    }
    if (typeof raw.coordinatorChatId === 'string' && CHAT_UUID.test(raw.coordinatorChatId)) {
      state.coordinatorChatId = raw.coordinatorChatId;
    }
    if (raw.coordinatorTitlePending === true) state.coordinatorTitlePending = true;
  }
  if (raw.coordinatorRequests !== undefined) {
    if (!Array.isArray(raw.coordinatorRequests) || raw.coordinatorRequests.length > 200
      || raw.coordinatorRequests.some((entry) => !entry || typeof entry.turnId !== 'string'
        || typeof entry.messageId !== 'string' || typeof entry.contentHash !== 'string'
        || typeof entry.displayText !== 'string' || entry.displayText.length > 8000)) {
      throw new BridgeError(ErrorCodes.state_corrupt, 'invalid coordinator request inventory');
    }
    state.coordinatorRequests = raw.coordinatorRequests.map((entry: Record<string, unknown>) => {
      const handoff = entry.handoff as Record<string, unknown> | undefined;
      if (handoff === undefined) {
        return { turnId: entry.turnId as string, messageId: entry.messageId as string,
          contentHash: entry.contentHash as string, displayText: entry.displayText as string };
      }
      if (!handoff || typeof handoff.chatId !== 'string' || !CHAT_UUID.test(handoff.chatId)
        || typeof handoff.subject !== 'string' || handoff.subject.length === 0
        || typeof handoff.messageId !== 'string' || handoff.messageId.length === 0) {
        throw new BridgeError(ErrorCodes.state_corrupt, 'invalid coordinator handoff receipt');
      }
      return { turnId: entry.turnId as string, messageId: entry.messageId as string,
        contentHash: entry.contentHash as string, displayText: entry.displayText as string,
        handoff: { chatId: handoff.chatId, subject: handoff.subject, messageId: handoff.messageId } };
    });
  }
  if (lastScreenSequence !== undefined) state.lastScreenSequence = lastScreenSequence;
  if (raw.repoKind === 'git' || raw.repoKind === 'folder') state.repoKind = raw.repoKind;
  if (raw.actualSurface === 'chat' || raw.actualSurface === 'terminal') state.actualSurface = raw.actualSurface;
  if (raw.controlOnly === true) state.controlOnly = true;
  if (raw.remoteGone === true) state.remoteGone = true;
  if (lastTurn) state.lastTurn = lastTurn;
  return state;
}
