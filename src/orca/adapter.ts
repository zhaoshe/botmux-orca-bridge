import { BridgeError, ErrorCodes } from '../errors.js';
import { parseItemSnapshot, type ItemSnapshot } from '../coordinator-item.js';
import type { OrcaCli, OrcaJsonResult } from './cli.js';

export interface RepoRow {
  id: string;
  path: string;
  kind: 'git' | 'folder';
  displayName: string;
}

export interface WorktreeRow {
  id: string;
  instanceId?: string;
  repoId: string;
  path: string;
  branch?: string;
  head?: string;
  isMainWorktree?: boolean;
}

export interface AgentRow {
  orcaSessionId?: string;
  kind?: 'chat' | 'terminal';
  agent?: string;
  state?: string;
  worktreeId?: string;
  terminalHandle?: string;
}

export interface LaunchResult {
  outcomeKind: 'chat' | 'terminal';
  handle: string;
  detail?: string;
  worktreeId?: string;
  worktreePath?: string;
  branch?: string;
  operationId?: string;
}

export type WaitOutcome = 'done' | 'shared' | 'timed_out' | 'unproven' | 'fenced' | 'refused';

export interface SendReceipt {
  requestId: string;
  raw: unknown;
}

export interface RunCreateResult {
  runId: string;
  raw: unknown;
}

export interface OrchestrationSendReceipt {
  messageId: string;
  raw: unknown;
}

export interface OrchestrationMail {
  id: string;
  type?: string;
  from?: string;
  to?: string;
  subject?: string;
  body?: string;
  sequence?: number;
  createdAt?: string;
  handled?: boolean;
  payload?: Record<string, unknown>;
  threadId?: string;
  raw: Record<string, unknown>;
}

export interface OrchestrationCheckResult {
  messages: OrchestrationMail[];
  timedOut: boolean;
  raw: unknown;
}

export interface OrchestrationTaskListResult {
  runId: string;
  legacyReadOnly: boolean;
  tasks: Array<Record<string, unknown>>;
  count: number;
  raw: unknown;
}

export interface BotChatRow {
  id: string;
  title?: string;
  lastActivityAt?: number;
  lastAsked?: string;
  lastSaid?: string | null;
  home?: boolean;
  homeOf?: string;
  self?: boolean;
  closed?: boolean;
  reason?: string;
  raw: Record<string, unknown>;
}

export interface BotChatOpenResult {
  chatId?: string;
  title?: string;
  focused?: boolean;
  raw: unknown;
}

export interface WaitResult {
  outcome: WaitOutcome;
  raw: unknown;
}

export interface ReadTool {
  name?: string;
  state?: string;
  shortened?: boolean;
  pending?: boolean;
}

export interface ReadEntry {
  kind?: string;
  role?: string;
  text?: string;
  name?: string;
  state?: string;
  pending?: boolean;
  shortened?: boolean;
  tools?: ReadTool[];
}

export interface ReadResult {
  entries: ReadEntry[];
  state?: string;
  limited?: boolean;
  raw: unknown;
}

export interface TerminalInfo {
  handle: string;
  connected?: boolean;
  writable?: boolean;
  orphaned?: boolean;
  ptyKilled?: boolean;
  ptyStopVerdict?: string;
  exitCause?: string;
  raw: unknown;
}

/**
 * Only the close receipt proves a stop. A sleeping terminal also reports
 * connected:false and writable:false, so `terminal show` is auxiliary.
 */
export function terminalStopped(info: TerminalInfo): boolean {
  return info.ptyKilled === true;
}

export interface AdapterOptions {
  agent: string;
  surface: 'chat' | 'terminal';
  worktreeMode: 'per-session' | 'existing' | 'child';
  parentWorktree?: string;
  baseBranch?: string;
  waitTimeoutS: number;
  pollMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function pickBoolean(record: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function pickNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Strip the address prefixes Orca accepts around a chat id. */
export function normalizeChatId(value: string): string {
  return value.replace(/^chat:/, '').replace(/^orca_session_id:/, '');
}

/** Strip the run: address prefix; `--run` takes the bare id. */
export function normalizeRunId(value: string): string {
  return value.replace(/^run:/, '');
}

function parsePayload(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseMail(raw: unknown): OrchestrationMail | undefined {
  if (!isRecord(raw)) return undefined;
  const id = pickString(raw, ['id', 'messageId']);
  if (!id) return undefined;
  const from = pickString(raw, ['from', 'from_handle', 'fromHandle']);
  const to = pickString(raw, ['to', 'to_handle', 'toHandle']);
  const type = pickString(raw, ['type']);
  const subject = pickString(raw, ['subject']);
  const body = typeof raw.body === 'string' ? raw.body : undefined;
  const sequence = pickNumber(raw, ['sequence']);
  const createdAt = pickString(raw, ['created_at', 'createdAt']);
  const threadId = pickString(raw, ['thread_id', 'threadId']);
  const payload = parsePayload(raw.payload);
  let handled: boolean | undefined;
  if (typeof raw.handled === 'boolean') handled = raw.handled;
  else if (typeof raw.read === 'number') handled = raw.read === 1;
  return {
    id,
    ...(type ? { type } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(subject ? { subject } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(sequence !== undefined ? { sequence } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(handled !== undefined ? { handled } : {}),
    ...(payload ? { payload } : {}),
    ...(threadId ? { threadId } : {}),
    raw,
  };
}

function parseMailArray(value: unknown): OrchestrationMail[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw) => {
    const mail = parseMail(raw);
    return mail ? [mail] : [];
  });
}

/** Strict proof reader: a single malformed inbox record invalidates the whole
 * snapshot instead of being silently omitted. */
function parseMailStrict(raw: unknown): OrchestrationMail {
  const bad = (): never => {
    throw new BridgeError(ErrorCodes.read_failed, 'orchestration inbox contains a malformed message record');
  };
  if (!isRecord(raw)) return bad();
  const id = pickString(raw, ['id', 'messageId']);
  const type = pickString(raw, ['type']);
  const from = pickString(raw, ['from', 'from_handle', 'fromHandle']);
  const to = pickString(raw, ['to', 'to_handle', 'toHandle']);
  if (!id || !type || !from || !to || typeof raw.subject !== 'string' || typeof raw.body !== 'string'
    || typeof raw.run_id !== 'string' || raw.run_id.length === 0) bad();
  if (raw.thread_id !== undefined && raw.thread_id !== null && typeof raw.thread_id !== 'string') bad();
  if (raw.threadId !== undefined && raw.threadId !== null && typeof raw.threadId !== 'string') bad();
  if (raw.payload !== undefined && raw.payload !== null) {
    if (typeof raw.payload === 'string') {
      if (!isRecord(parsePayload(raw.payload))) bad();
    } else if (!isRecord(raw.payload)) {
      bad();
    }
  }
  if (raw.created_at !== undefined && typeof raw.created_at !== 'string') bad();
  if (raw.createdAt !== undefined && typeof raw.createdAt !== 'string') bad();
  if (raw.sequence !== undefined && (typeof raw.sequence !== 'number' || !Number.isFinite(raw.sequence))) bad();
  if (raw.read !== undefined && (typeof raw.read !== 'number' || !Number.isFinite(raw.read))) bad();
  if (raw.handled !== undefined && typeof raw.handled !== 'boolean') bad();
  const mail = parseMail(raw);
  if (!mail) bad();
  return mail!;
}

function parseMailArrayStrict(value: unknown): OrchestrationMail[] {
  if (!Array.isArray(value)) {
    throw new BridgeError(ErrorCodes.read_failed, 'orchestration inbox messages is not an array');
  }
  return value.map(parseMailStrict);
}

function expectOkValue(result: OrcaJsonResult, code: (typeof ErrorCodes)[keyof typeof ErrorCodes], what: string): unknown {
  if (result.ok && result.result !== undefined) return result.result;
  throw new BridgeError(code, `${what} failed: ${result.errorText || `exit ${result.exitCode}`}`, {
    status: result.transportFailure ? 'ambiguous' : 'failed',
  });
}

/**
 * Mutating orchestration calls have their own recovery id. Keep the CLI's
 * retry id in the error text so the session can persist and replay it; a
 * structured refusal stays definitive, while a missing envelope is ambiguous.
 */
function expectMutationOk(result: OrcaJsonResult, code: (typeof ErrorCodes)[keyof typeof ErrorCodes], what: string): Record<string, unknown> {
  if (result.ok && isRecord(result.result)) return result.result;
  if (result.ok) {
    throw new BridgeError(code, `${what} returned no JSON object`, { status: 'ambiguous' });
  }
  const data = result.errorData;
  const retryId = (data ? pickString(data, ['orchestrationRequestId', 'retryRequestId', 'requestId']) : undefined)
    ?? /--retry-request\s+([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/.exec(result.errorText)?.[1]
    ?? /Orchestration mutation request ID:\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/.exec(result.errorText)?.[1];
  const definitive = data?.effectsApplied === false || data?.requestSent === false;
  const ambiguous = !definitive && (
    result.transportFailure
    || data?.retrySafe === true
    || /operation_unknown|outcome_unknown|runtime_unavailable|runtime_timeout|timed out after|transport failure/i.test(result.errorText)
  );
  const base = `${what} failed: ${result.errorText || `exit ${result.exitCode}`}`;
  const message = retryId && ambiguous ? `${base}; re-issue with --retry-request ${retryId}` : base;
  throw new BridgeError(code, message, {
    status: ambiguous ? 'ambiguous' : 'failed',
    retryable: ambiguous && Boolean(retryId),
  });
}

function expectOk(result: OrcaJsonResult, code: (typeof ErrorCodes)[keyof typeof ErrorCodes], what: string): Record<string, unknown> {
  if (!result.ok || !isRecord(result.result)) {
    const unknown = result.errorData?.launchOutcome === 'unknown' || /agent_session_operation_unknown/.test(result.errorText);
    // A missing envelope means the outcome is unknown; a structured error is a
    // refusal that proves nothing was accepted.
    throw new BridgeError(code, `${what} failed: ${result.errorText || `exit ${result.exitCode}`}`, {
      status: result.transportFailure || unknown ? 'ambiguous' : 'failed',
      retryable: unknown ? result.errorData?.retrySafe === true : false,
    });
  }
  return result.result;
}

/** Thin, typed wrapper over the public Orca CLI. No Orca internals are used. */
export class OrcaAdapter {
  constructor(private readonly cli: OrcaCli, private readonly options: AdapterOptions) {}

  // ------------------------------------------------------- bot-chat / Run

  async botItemShow(uid: string, after: string | undefined, options: {
    signal: AbortSignal;
    timeoutMs: number;
    readerThreadId?: string;
    readerRunId?: string;
  }): Promise<ItemSnapshot> {
    const { readerThreadId, readerRunId, ...runOptions } = options;
    const result = await this.cli.run(['bot', 'item', 'show', uid, ...(after ? ['--after', after] : [])], {
      ...runOptions,
      env: {
        ORCA_FAKE_READER_THREAD_ID: readerThreadId ?? '',
        ORCA_FAKE_READER_RUN_ID: readerRunId ?? '',
      },
    });
    return parseItemSnapshot(expectOkValue(result, ErrorCodes.read_failed, 'bot item show'));
  }

  async runCreate(objective: string, retryRequest?: string): Promise<RunCreateResult> {
    const args = [
      'orchestration', 'run-create',
      '--objective', objective,
      ...(retryRequest ? ['--retry-request', retryRequest] : []),
    ];
    const result = await this.cli.run(args);
    const body = expectMutationOk(result, ErrorCodes.reconcile_failed, 'orchestration run-create');
    const run = isRecord(body.run) ? body.run : body;
    const rawRunId = pickString(run, ['runId', 'id']);
    if (!rawRunId) {
      throw new BridgeError(ErrorCodes.reconcile_failed, 'orchestration run-create returned no runId', { status: 'ambiguous' });
    }
    return { runId: normalizeRunId(rawRunId), raw: body };
  }

  /**
   * Send a question to a bot chat. Replies are addressed to the sender, so a
   * bridge process sends as its Run (`--from run:<id>`); otherwise the reply
   * lands on the terminal mailbox and `check --run` cannot see it.
   */
  async orchestrationSend(input: {
    bot: string;
    chat: string | 'new';
    subject: string;
    body: string;
    run: string;
    retryRequest?: string;
    from?: string;
    type?: 'question' | 'handoff' | 'status';
  }): Promise<OrchestrationSendReceipt> {
    const runId = normalizeRunId(input.run);
    const from = input.from ?? `run:${runId}`;
    const args = [
      'orchestration', 'send',
      '--to', `bot:${input.bot}`,
      '--chat', input.chat,
      '--type', input.type ?? 'question',
      '--subject', input.subject,
      '--body', input.body,
      '--run', runId,
      '--from', from,
      ...(input.retryRequest ? ['--retry-request', input.retryRequest] : []),
    ];
    const result = await this.cli.run(args);
    const body = expectMutationOk(result, ErrorCodes.send_failed, 'orchestration send');
    const message = isRecord(body.message) ? body.message : undefined;
    const receipt = isRecord(body.receipt) ? body.receipt : undefined;
    const messageId = pickString(body, ['messageId', 'id'])
      ?? (message ? pickString(message, ['id', 'messageId']) : undefined)
      ?? (receipt ? pickString(receipt, ['messageId']) : undefined);
    if (!messageId) {
      throw new BridgeError(ErrorCodes.send_failed, 'orchestration send returned no messageId', { status: 'ambiguous' });
    }
    return { messageId, raw: body };
  }

  async orchestrationCheck(run: string, wait: boolean, timeoutMs: number, signal?: AbortSignal): Promise<OrchestrationCheckResult> {
    const runId = normalizeRunId(run);
    const args = [
      'orchestration', 'check',
      '--run', runId,
      ...(wait ? ['--wait', '--timeout-ms', String(timeoutMs)] : []),
    ];
    const result = await this.cli.run(args, {
      ...(wait ? { timeoutMs: timeoutMs + 30_000 } : {}),
      ...(signal ? { signal } : {}),
    });
    if (result.ok) {
      const body = isRecord(result.result) ? result.result : {};
      return {
        messages: parseMailArray(body.messages),
        timedOut: body.timedOut === true || body.timed_out === true,
        raw: result.result,
      };
    }
    if (result.exitCode === 2 || /timed[_ -]?out/i.test(result.errorText)) {
      return { messages: [], timedOut: true, raw: result.result };
    }
    if (/consumer_fenced/i.test(result.errorText)) {
      throw new BridgeError(ErrorCodes.turn_fenced, `orchestration check lost the Run consumer: ${result.errorText}`);
    }
    const code = /run_not_found|dispatch_inactive/i.test(result.errorText) ? ErrorCodes.remote_gone : ErrorCodes.read_failed;
    throw new BridgeError(code, `orchestration check failed: ${result.errorText || `exit ${result.exitCode}`}`, {
      status: result.transportFailure ? 'ambiguous' : 'failed',
    });
  }

  async orchestrationInbox(run: string, options: { limit?: number; full?: boolean; timeoutMs?: number; signal?: AbortSignal; strict?: boolean } = {}): Promise<OrchestrationMail[]> {
    const args = [
      'orchestration', 'inbox',
      '--run', normalizeRunId(run),
      ...(options.limit ? ['--limit', String(options.limit)] : []),
      ...(options.full ? ['--full'] : []),
    ];
    const result = await this.cli.run(args, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const body = expectOkValue(result, ErrorCodes.reconcile_failed, 'orchestration inbox');
    if (!isRecord(body)) {
      if (options.strict) throw new BridgeError(ErrorCodes.read_failed, 'orchestration inbox returned an invalid envelope');
      return [];
    }
    if (!Array.isArray(body.messages)) {
      if (options.strict) throw new BridgeError(ErrorCodes.read_failed, 'orchestration inbox messages is not an array');
      return [];
    }
    if (options.strict) {
      if (typeof body.count !== 'number' || !Number.isSafeInteger(body.count) || body.count !== body.messages.length
        || (options.limit !== undefined && body.count >= options.limit)
        || (body.nextCursor !== undefined && body.nextCursor !== null)
        || (body.next_cursor !== undefined && body.next_cursor !== null)
        || body.hasMore === true || body.has_more === true || body.hasNextPage === true || body.has_next_page === true
        || body.truncated === true || body.incomplete === true || body.limited === true) {
        throw new BridgeError(ErrorCodes.read_failed,
          'orchestration inbox returned an incomplete or truncated message snapshot');
      }
      return parseMailArrayStrict(body.messages);
    }
    return parseMailArray(body.messages);
  }

  /** Read the public Run task list. Only a complete, non-legacy empty list can
   * prove that no recorded work exists for a native no-reply settlement. */
  async orchestrationTaskList(
    run: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<OrchestrationTaskListResult> {
    const runId = normalizeRunId(run);
    const result = await this.cli.run(['orchestration', 'task-list', '--run', runId, '--full'], options);
    const body = expectOkValue(result, ErrorCodes.read_failed, 'orchestration task-list');
    if (!isRecord(body) || body.runId !== runId || typeof body.legacyReadOnly !== 'boolean'
        || !Array.isArray(body.tasks) || typeof body.count !== 'number'
        || !Number.isSafeInteger(body.count) || body.count < 0 || body.count !== body.tasks.length
        || (body.nextCursor !== undefined && body.nextCursor !== null)
        || (body.next_cursor !== undefined && body.next_cursor !== null)
        || body.hasMore === true || body.has_more === true
        || body.truncated === true || body.incomplete === true) {
      throw new BridgeError(ErrorCodes.read_failed,
        'orchestration task-list returned an invalid, incomplete or unsupported task list');
    }
    return {
      runId,
      legacyReadOnly: body.legacyReadOnly,
      tasks: body.tasks as Array<Record<string, unknown>>,
      count: body.count,
      raw: body,
    };
  }

  async botChats(bot: string, all = false): Promise<BotChatRow[]> {
    const args = ['bot', 'chats', '--bot', bot, ...(all ? ['--all'] : [])];
    const result = await this.cli.run(args);
    const body = expectOkValue(result, ErrorCodes.reconcile_failed, 'bot chats');
    const rows = Array.isArray(body)
      ? body
      : isRecord(body) && Array.isArray(body.chats)
        ? body.chats
        : isRecord(body) && Array.isArray(body.botChats)
          ? body.botChats
          : [];
    return rows.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const id = pickString(raw, ['id', 'chatId']);
      if (!id) return [];
      const title = pickString(raw, ['title']);
      const lastActivityAt = pickNumber(raw, ['lastActivityAt', 'last_activity_at']);
      const lastAsked = pickString(raw, ['lastAsked', 'last_asked']);
      const lastSaid = typeof raw.lastSaid === 'string' ? raw.lastSaid : raw.lastSaid === null ? null : undefined;
      const home = pickBoolean(raw, ['home']);
      const homeOf = pickString(raw, ['homeOf', 'home_of']);
      const self = pickBoolean(raw, ['self']);
      const closed = pickBoolean(raw, ['closed']);
      const reason = pickString(raw, ['reason']);
      return [{
        id,
        ...(title ? { title } : {}),
        ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
        ...(lastAsked ? { lastAsked } : {}),
        ...(lastSaid !== undefined ? { lastSaid } : {}),
        ...(home !== undefined ? { home } : {}),
        ...(homeOf ? { homeOf } : {}),
        ...(self !== undefined ? { self } : {}),
        ...(closed !== undefined ? { closed } : {}),
        ...(reason ? { reason } : {}),
        raw,
      }];
    });
  }

  async botChatOpen(bot: string, chatId: string): Promise<BotChatOpenResult> {
    const result = await this.cli.run(['bot', 'chats', 'open', chatId, '--bot', bot]);
    const body = expectOkValue(result, ErrorCodes.reconcile_failed, 'bot chats open');
    const record = isRecord(body) ? body : {};
    const chat = isRecord(record.chat) ? record.chat : undefined;
    const returnedChatId = pickString(record, ['chatId', 'id']) ?? (chat ? pickString(chat, ['id', 'chatId']) : undefined);
    const title = pickString(record, ['title']) ?? (chat ? pickString(chat, ['title']) : undefined);
    const focused = pickBoolean(record, ['focused']);
    return {
      ...(returnedChatId ? { chatId: normalizeChatId(returnedChatId) } : {}),
      ...(title ? { title } : {}),
      ...(focused !== undefined ? { focused } : {}),
      raw: body,
    };
  }

  async chatRename(chatId: string, name: string): Promise<void> {
    const result = await this.cli.run(['chat', 'rename', '--session', `orca_session_id:${normalizeChatId(chatId)}`, '--name', name]);
    const body = expectMutationOk(result, ErrorCodes.reconcile_failed, 'chat rename');
    if (body.applied !== true || body.name !== name) {
      throw new BridgeError(ErrorCodes.reconcile_failed, 'Orca did not confirm the requested chat name', { status: 'ambiguous' });
    }
  }

  async listRepos(): Promise<RepoRow[]> {
    const result = expectOk(await this.cli.run(['repo', 'list']), ErrorCodes.repo_resolve_failed, 'repo list');
    const repos = Array.isArray(result.repos) ? result.repos : [];
    return repos.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const id = pickString(raw, ['id']);
      const path = pickString(raw, ['path']);
      if (!id || !path) return [];
      return [{
        id,
        path,
        kind: raw.kind === 'folder' ? 'folder' : 'git',
        displayName: pickString(raw, ['displayName', 'name']) ?? path,
      }];
    });
  }

  async addRepo(path: string, kind: 'git' | 'folder'): Promise<RepoRow> {
    const result = expectOk(await this.cli.run(['repo', 'add', '--path', path, '--kind', kind]), ErrorCodes.repo_resolve_failed, 'repo add');
    const repo = isRecord(result.repo) ? result.repo : result;
    const id = pickString(repo, ['id', 'repoId']);
    const repoPath = pickString(repo, ['path']) ?? path;
    if (!id) throw new BridgeError(ErrorCodes.repo_resolve_failed, 'repo add returned no repo id');
    return { id, path: repoPath, kind, displayName: pickString(repo, ['displayName', 'name']) ?? repoPath };
  }

  async listWorktrees(repoId?: string): Promise<WorktreeRow[]> {
    const args = repoId ? ['worktree', 'list', '--repo', `id:${repoId}`] : ['worktree', 'list'];
    const result = expectOk(await this.cli.run(args), ErrorCodes.reconcile_failed, 'worktree list');
    const rows = Array.isArray(result.worktrees) ? result.worktrees : [];
    return rows.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const id = pickString(raw, ['id']);
      const path = pickString(raw, ['path']);
      if (!id || !path) return [];
      const branch = pickString(raw, ['branch']);
      const head = pickString(raw, ['head']);
      const instanceId = pickString(raw, ['instanceId']);
      return [{
        id,
        path,
        repoId: pickString(raw, ['repoId']) ?? '',
        ...(branch ? { branch } : {}),
        ...(head ? { head } : {}),
        ...(instanceId ? { instanceId } : {}),
        ...(typeof raw.isMainWorktree === 'boolean' ? { isMainWorktree: raw.isMainWorktree } : {}),
      }];
    });
  }

  async listAgents(worktreeSelector?: string): Promise<AgentRow[]> {
    const args = worktreeSelector ? ['agent', 'list', '--worktree', worktreeSelector] : ['agent', 'list'];
    const result = expectOk(await this.cli.run(args), ErrorCodes.reconcile_failed, 'agent list');
    const rows = Array.isArray(result.agents) ? result.agents : [];
    return rows.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const orcaSessionId = pickString(raw, ['orcaSessionId', 'orca_session_id']);
      const worktreeId = pickString(raw, ['worktreeId']);
      const kind = raw.kind === 'terminal' ? 'terminal' as const : raw.kind === 'chat' ? 'chat' as const : undefined;
      const agent = pickString(raw, ['agent']);
      const state = pickString(raw, ['state']);
      const terminalHandle = pickString(raw, ['terminalHandle', 'terminal_handle', 'handle']);
      return [{
        ...(orcaSessionId ? { orcaSessionId } : {}),
        ...(kind ? { kind } : {}),
        ...(agent ? { agent } : {}),
        ...(state ? { state } : {}),
        ...(worktreeId ? { worktreeId } : {}),
        ...(terminalHandle ? { terminalHandle } : {}),
      }];
    });
  }

  async agentShow(
    sessionId: string,
    options: { timeoutMs?: number; signal?: AbortSignal; strict?: boolean } = {},
  ): Promise<{ places: AgentRow[]; state?: string }> {
    const { strict, ...runOptions } = options;
    const result = expectOk(await this.cli.run(['agent', 'show', sessionId], runOptions), ErrorCodes.reconcile_failed, 'agent show');
    if (strict && !Array.isArray(result.places)) {
      throw new BridgeError(ErrorCodes.read_failed, 'agent show returned no places array');
    }
    const places = Array.isArray(result.places) ? result.places : [];
    const rows: AgentRow[] = places.flatMap((raw) => {
      if (!isRecord(raw)) {
        if (strict) throw new BridgeError(ErrorCodes.read_failed, 'agent show contains a malformed place record');
        return [];
      }
      const orcaSessionId = pickString(raw, ['orcaSessionId']);
      const state = pickString(raw, ['state']);
      const worktreeId = pickString(raw, ['worktreeId']);
      const terminalHandle = pickString(raw, ['terminalHandle', 'handle']);
      if (strict && (!orcaSessionId || (raw.kind !== 'chat' && raw.kind !== 'terminal') || !state
        || (raw.worktreeId !== undefined && typeof raw.worktreeId !== 'string')
        || (raw.terminalHandle !== undefined && typeof raw.terminalHandle !== 'string')
        || (raw.handle !== undefined && typeof raw.handle !== 'string'))) {
        throw new BridgeError(ErrorCodes.read_failed, 'agent show contains a malformed place record');
      }
      return [{
        ...(orcaSessionId ? { orcaSessionId } : {}),
        ...(raw.kind === 'terminal' ? { kind: 'terminal' as const } : raw.kind === 'chat' ? { kind: 'chat' as const } : {}),
        ...(state ? { state } : {}),
        ...(worktreeId ? { worktreeId } : {}),
        ...(terminalHandle ? { terminalHandle } : {}),
      }];
    });
    const state = pickString(result, ['state']) ?? rows.find((row) => row.state)?.state;
    return { places: rows, ...(state ? { state } : {}) };
  }

  /**
   * Create a worktree with its agent. `retryLaunch` replays a lost reply
   * instead of creating a second worktree.
   */
  async createWorktree(input: {
    repoId: string;
    name: string;
    retryLaunch?: string;
    parentWorktree?: string;
  }): Promise<LaunchResult> {
    const args = [
      'worktree', 'create',
      '--repo', `id:${input.repoId}`,
      '--name', input.name,
      '--agent', this.options.agent,
      '--surface', this.options.surface,
      ...(input.parentWorktree ? ['--parent-worktree', input.parentWorktree] : ['--no-parent']),
      ...(this.options.baseBranch ? ['--base-branch', this.options.baseBranch] : []),
      ...(input.retryLaunch ? ['--retry-launch', input.retryLaunch] : []),
    ];
    const result = expectOk(await this.cli.run(args), ErrorCodes.worktree_create_failed, 'worktree create');
    return this.parseLaunch(result, ErrorCodes.worktree_create_failed);
  }

  /** Launch an agent in an existing workspace without creating a worktree. */
  async launchAgent(input: { worktreeSelector: string; retryLaunch?: string }): Promise<LaunchResult> {
    const args = [
      'agent', 'launch',
      '--agent', this.options.agent,
      '--worktree', input.worktreeSelector,
      '--surface', this.options.surface,
      ...(input.retryLaunch ? ['--retry-launch', input.retryLaunch] : []),
    ];
    const result = expectOk(await this.cli.run(args), ErrorCodes.agent_launch_failed, 'agent launch');
    return this.parseLaunch(result, ErrorCodes.agent_launch_failed);
  }

  /** Create a worktree without starting an agent, for callers that must prepare it first. */
  async createBareWorktree(input: { repoId: string; name: string; parentWorktree?: string }): Promise<{ worktreeId: string; worktreePath: string; branch?: string }> {
    const args = [
      'worktree', 'create',
      '--repo', `id:${input.repoId}`,
      '--name', input.name,
      ...(input.parentWorktree ? ['--parent-worktree', input.parentWorktree] : ['--no-parent']),
    ];
    const result = expectOk(await this.cli.run(args), ErrorCodes.worktree_create_failed, 'worktree create');
    const worktree = isRecord(result.worktree) ? result.worktree : result;
    const worktreeId = pickString(worktree, ['id', 'worktreeId']);
    const worktreePath = pickString(worktree, ['path', 'worktreePath']);
    if (!worktreeId || !worktreePath) throw new BridgeError(ErrorCodes.worktree_create_failed, 'worktree create returned no worktree id or path');
    const branch = pickString(worktree, ['branch']);
    return { worktreeId, worktreePath, ...(branch ? { branch } : {}) };
  }

  private parseLaunch(result: Record<string, unknown>, code: (typeof ErrorCodes)[keyof typeof ErrorCodes]): LaunchResult {
    const launch = isRecord(result.launch) ? result.launch : undefined;
    // `worktree create` nests the launch under result.launch; `agent launch`
    // puts outcome, receipt and worktreeId at the top level of result.
    const outcome = (launch && isRecord(launch.outcome) ? launch.outcome : undefined)
      ?? (isRecord(result.outcome) ? result.outcome : undefined);
    const rawKind = pickString(outcome ?? {}, ['kind']);
    const kind = rawKind === 'chat' || rawKind === 'structured' ? 'chat' : rawKind === 'terminal' ? 'terminal' : undefined;
    const handle = pickString(outcome ?? {}, ['sessionId', 'handle'])
      ?? pickString(result, ['agentTerminalHandle', 'terminalHandle', 'handle']);
    if (!kind || !handle) {
      const operationId = pickString(result, ['operationId', 'launchOperationId'])
        ?? (launch ? pickString(launch, ['operationId']) : undefined);
      throw new BridgeError(code, `launch result did not name a structured outcome and handle${operationId ? `; recovery: --retry-launch ${operationId}` : ''}`, { status: 'ambiguous', retryable: Boolean(operationId) });
    }
    const receipt = (launch && isRecord(launch.receipt) ? launch.receipt : undefined)
      ?? (isRecord(result.receipt) ? result.receipt : undefined);
    const detail = receipt ? pickString(receipt, ['detail']) : undefined;
    const worktree = isRecord(result.worktree) ? result.worktree : undefined;
    const worktreeId = worktree ? pickString(worktree, ['id']) : pickString(result, ['worktreeId', 'worktree.id']);
    const worktreePath = worktree ? pickString(worktree, ['path']) : pickString(result, ['worktreePath']);
    const branch = worktree ? pickString(worktree, ['branch']) : pickString(result, ['branch']);
    const operationId = pickString(result, ['operationId', 'launchOperationId']);
    return {
      outcomeKind: kind,
      handle,
      ...(detail ? { detail } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
      ...(operationId ? { operationId } : {}),
    };
  }

  async agentSend(sessionId: string, text: string, retryRequest?: string): Promise<SendReceipt> {
    const args = ['agent', 'send', sessionId, text, ...(retryRequest ? ['--retry-request', retryRequest] : [])];
    const result = expectOk(await this.cli.run(args), ErrorCodes.send_failed, 'agent send');
    const receipt = isRecord(result.receipt) ? result.receipt : undefined;
    const mutation = isRecord(result.mutation) ? result.mutation : undefined;
    const requestId = pickString(result, ['requestId', 'request_id', 'requestID'])
      ?? (receipt ? pickString(receipt, ['requestId']) : undefined)
      ?? (mutation ? pickString(mutation, ['requestId']) : undefined);
    if (!requestId) throw new BridgeError(ErrorCodes.send_failed, 'agent send returned no requestId');
    return { requestId, raw: result };
  }

  async agentWait(requestId: string, timeoutS: number, signal?: AbortSignal): Promise<WaitResult> {
    const result = await this.cli.run(['agent', 'wait', requestId, '--timeout', String(timeoutS)], { timeoutMs: (timeoutS + 30) * 1000, ...(signal ? { signal } : {}) });
    const body = isRecord(result.result) ? result.result : {};
    // `status` carries the documented wait outcome; `outcome` is the turn result.
    const rawOutcome = pickString(body, ['status', 'outcome']);
    let outcome: WaitOutcome;
    if (rawOutcome === 'done' || rawOutcome === 'shared' || rawOutcome === 'timed_out' || rawOutcome === 'unproven' || rawOutcome === 'fenced' || rawOutcome === 'refused') {
      outcome = rawOutcome;
    } else if (result.exitCode === 0) {
      outcome = 'done';
    } else if (result.exitCode === 2) {
      outcome = 'timed_out';
    } else {
      outcome = 'unproven';
    }
    return { outcome, raw: result.result };
  }

  async agentRead(
    sessionId: string,
    limit = 20,
    options: { traceRole?: string; timeoutMs?: number; signal?: AbortSignal; strict?: boolean } = {},
  ): Promise<ReadResult> {
    const { traceRole, strict, ...runOptions } = options;
    const result = expectOk(
      await this.cli.run(['agent', 'read', sessionId, '--limit', String(limit)], {
        ...runOptions,
        ...(traceRole ? { traceRole } : {}),
      }),
      ErrorCodes.read_failed,
      'agent read',
    );
    if (strict && !Array.isArray(result.entries)) {
      throw new BridgeError(ErrorCodes.read_failed, 'agent read returned no entries array');
    }
    if (strict && result.state !== undefined && typeof result.state !== 'string') {
      throw new BridgeError(ErrorCodes.read_failed, 'agent read returned an invalid state');
    }
    if (strict && result.limited !== undefined && typeof result.limited !== 'boolean') {
      throw new BridgeError(ErrorCodes.read_failed, 'agent read returned an invalid limited marker');
    }
    const entries = Array.isArray(result.entries) ? result.entries : [];
    const malformedEntry = (): ReadEntry => ({
      kind: 'message', role: 'user', text: '[malformed transcript entry]',
    });
    const malformedTool = (): ReadTool => ({ name: '', state: 'malformed' });
    const parsed: ReadEntry[] = entries.flatMap((raw) => {
      if (!isRecord(raw)) {
        if (strict) throw new BridgeError(ErrorCodes.read_failed, 'agent read contains a malformed transcript entry');
        return [malformedEntry()];
      }
      const kind = pickString(raw, ['kind']);
      const role = pickString(raw, ['role']);
      const name = pickString(raw, ['name']);
      const state = pickString(raw, ['state']);
      const pending = pickBoolean(raw, ['pending']);
      const shortened = pickBoolean(raw, ['shortened']);
      if (strict) {
        if (!kind || (raw.role !== undefined && typeof raw.role !== 'string')
          || (raw.text !== undefined && typeof raw.text !== 'string')
          || (raw.name !== undefined && typeof raw.name !== 'string')
          || (raw.state !== undefined && typeof raw.state !== 'string')
          || (raw.pending !== undefined && typeof raw.pending !== 'boolean')
          || (raw.shortened !== undefined && typeof raw.shortened !== 'boolean')) {
          throw new BridgeError(ErrorCodes.read_failed, 'agent read contains a malformed transcript entry');
        }
        if (kind === 'message' && (!role || typeof raw.text !== 'string')) {
          throw new BridgeError(ErrorCodes.read_failed, 'agent read contains a malformed message entry');
        }
        if (kind === 'tool' && (!name || !state)) {
          throw new BridgeError(ErrorCodes.read_failed, 'agent read contains a malformed tool entry');
        }
      }
      let tools: ReadTool[] | undefined;
      if (raw.tools !== undefined) {
        if (!Array.isArray(raw.tools)) {
          if (strict) throw new BridgeError(ErrorCodes.read_failed, 'agent read contains malformed nested tools');
          tools = [malformedTool()];
        } else {
          tools = raw.tools.flatMap((tool) => {
            if (!isRecord(tool)) {
              if (strict) throw new BridgeError(ErrorCodes.read_failed, 'agent read contains a malformed nested tool');
              return [malformedTool()];
            }
            const toolName = pickString(tool, ['name']);
            const toolState = pickString(tool, ['state']);
            const toolShortened = pickBoolean(tool, ['shortened']);
            const toolPending = pickBoolean(tool, ['pending']);
            if (strict && (!toolName || !toolState
              || (tool.shortened !== undefined && typeof tool.shortened !== 'boolean')
              || (tool.pending !== undefined && typeof tool.pending !== 'boolean'))) {
              throw new BridgeError(ErrorCodes.read_failed, 'agent read contains a malformed nested tool');
            }
            return [{
              ...(toolName ? { name: toolName } : {}),
              ...(toolState ? { state: toolState } : {}),
              ...(toolShortened !== undefined ? { shortened: toolShortened } : {}),
              ...(toolPending !== undefined ? { pending: toolPending } : {}),
            }];
          });
        }
      }
      return [{
        ...(kind ? { kind } : {}),
        ...(role ? { role } : {}),
        ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
        ...(name ? { name } : {}),
        ...(state ? { state } : {}),
        ...(pending !== undefined ? { pending } : {}),
        ...(shortened !== undefined ? { shortened } : {}),
        ...(tools && tools.length > 0 ? { tools } : {}),
      }];
    });
    const state = pickString(result, ['state']);
    const limited = pickBoolean(result, ['limited']);
    return {
      entries: parsed,
      ...(state ? { state } : {}),
      ...(limited !== undefined ? { limited } : {}),
      raw: result,
    };
  }

  async terminalSend(handle: string, text: string, options?: { waitSubmitS?: number; retryRequest?: string }): Promise<{ requestId?: string; raw: Record<string, unknown> }> {
    const args = [
      'terminal', 'send',
      '--terminal', handle,
      '--text', text,
      '--enter',
      ...(options?.waitSubmitS ? ['--wait-submit', String(options.waitSubmitS)] : []),
      ...(options?.retryRequest ? ['--retry-request', options.retryRequest] : []),
    ];
    const result = expectOk(await this.cli.run(args), ErrorCodes.send_failed, 'terminal send');
    const send = isRecord(result.send) ? result.send : undefined;
    const prompt = send && isRecord(send.prompt) ? send.prompt : undefined;
    const requestId = (prompt ? pickString(prompt, ['requestId']) : undefined)
      ?? pickString(result, ['requestId'])
      ?? (isRecord(result.receipt) ? pickString(result.receipt, ['requestId']) : undefined);
    return { ...(requestId ? { requestId } : {}), raw: result };
  }

  async terminalWaitIdle(handle: string, timeoutMs: number, signal?: AbortSignal): Promise<{ satisfied: boolean; gone: boolean; raw: unknown }> {
    const result = await this.cli.run(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', String(timeoutMs)], { timeoutMs: timeoutMs + 30_000, ...(signal ? { signal } : {}) });
    const body = isRecord(result.result) ? result.result : {};
    const wait = isRecord(body.wait) ? body.wait : body;
    const satisfied = wait.satisfied === true;
    const gone = !result.ok && /not_found|no terminal|terminal_exited|exited/i.test(result.errorText);
    return { satisfied, gone, raw: result.result };
  }

  async terminalShow(handle: string): Promise<TerminalInfo> {
    const result = expectOk(await this.cli.run(['terminal', 'show', '--terminal', handle]), ErrorCodes.reconcile_failed, 'terminal show');
    const terminal = isRecord(result.terminal) ? result.terminal : result;
    const exitCause = isRecord(terminal.exitCause) ? pickString(terminal.exitCause, ['kind']) : undefined;
    return {
      handle: pickString(terminal, ['handle']) ?? handle,
      ...(typeof terminal.connected === 'boolean' ? { connected: terminal.connected } : {}),
      ...(typeof terminal.writable === 'boolean' ? { writable: terminal.writable } : {}),
      ...(typeof terminal.orphaned === 'boolean' ? { orphaned: terminal.orphaned } : {}),
      ...(exitCause ? { exitCause } : {}),
      raw: result,
    };
  }

  async listTerminals(worktreeSelector?: string): Promise<Array<{ handle: string; worktreeId?: string; connected?: boolean; writable?: boolean; title?: string }>> {
    const args = worktreeSelector ? ['terminal', 'list', '--worktree', worktreeSelector] : ['terminal', 'list'];
    const result = expectOk(await this.cli.run(args), ErrorCodes.reconcile_failed, 'terminal list');
    const rows = Array.isArray(result.terminals) ? result.terminals : [];
    return rows.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const handle = pickString(raw, ['handle']);
      if (!handle) return [];
      const worktreeId = pickString(raw, ['worktreeId']);
      const title = pickString(raw, ['title']);
      return [{
        handle,
        ...(worktreeId ? { worktreeId } : {}),
        ...(typeof raw.connected === 'boolean' ? { connected: raw.connected } : {}),
        ...(typeof raw.writable === 'boolean' ? { writable: raw.writable } : {}),
        ...(title ? { title } : {}),
      }];
    });
  }

  async terminalClose(handle: string): Promise<TerminalInfo> {
    const result = expectOk(await this.cli.run(['terminal', 'close', '--terminal', handle]), ErrorCodes.cancel_unproven, 'terminal close');
    const close = isRecord(result.close) ? result.close : result;
    const ptyStopVerdict = pickString(close, ['ptyStopVerdict']);
    return {
      handle: pickString(close, ['handle']) ?? handle,
      ...(typeof close.ptyKilled === 'boolean' ? { ptyKilled: close.ptyKilled } : {}),
      ...(ptyStopVerdict ? { ptyStopVerdict } : {}),
      raw: result,
    };
  }
}
