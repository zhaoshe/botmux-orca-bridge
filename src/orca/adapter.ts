import { BridgeError, ErrorCodes } from '../errors.js';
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

export interface WaitResult {
  outcome: WaitOutcome;
  raw: unknown;
}

export interface ReadEntry {
  kind?: string;
  role?: string;
  text?: string;
}

export interface ReadResult {
  entries: ReadEntry[];
  state?: string;
  raw: unknown;
}

export interface TerminalInfo {
  handle: string;
  status?: string;
  raw: unknown;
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

  async agentShow(sessionId: string): Promise<{ places: AgentRow[]; state?: string }> {
    const result = expectOk(await this.cli.run(['agent', 'show', sessionId]), ErrorCodes.reconcile_failed, 'agent show');
    const places = Array.isArray(result.places) ? result.places : [];
    const rows: AgentRow[] = places.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const orcaSessionId = pickString(raw, ['orcaSessionId']);
      const state = pickString(raw, ['state']);
      const worktreeId = pickString(raw, ['worktreeId']);
      const terminalHandle = pickString(raw, ['terminalHandle', 'handle']);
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

  async agentWait(requestId: string, timeoutS: number): Promise<WaitResult> {
    const result = await this.cli.run(['agent', 'wait', requestId, '--timeout', String(timeoutS)], { timeoutMs: (timeoutS + 30) * 1000 });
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

  async agentRead(sessionId: string, limit = 20): Promise<ReadResult> {
    const result = expectOk(await this.cli.run(['agent', 'read', sessionId, '--limit', String(limit)]), ErrorCodes.read_failed, 'agent read');
    const entries = Array.isArray(result.entries) ? result.entries : [];
    const parsed: ReadEntry[] = entries.flatMap((raw) => {
      if (!isRecord(raw)) return [];
      const kind = pickString(raw, ['kind']);
      const role = pickString(raw, ['role']);
      return [{
        ...(kind ? { kind } : {}),
        ...(role ? { role } : {}),
        ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
      }];
    });
    const state = pickString(result, ['state']);
    return { entries: parsed, ...(state ? { state } : {}), raw: result };
  }

  async terminalSend(handle: string, text: string, options?: { waitSubmitS?: number; retryRequest?: string }): Promise<Record<string, unknown>> {
    const args = [
      'terminal', 'send',
      '--terminal', handle,
      '--text', text,
      '--enter',
      ...(options?.waitSubmitS ? ['--wait-submit', String(options.waitSubmitS)] : []),
      ...(options?.retryRequest ? ['--retry-request', options.retryRequest] : []),
    ];
    return expectOk(await this.cli.run(args), ErrorCodes.send_failed, 'terminal send');
  }

  async terminalWaitIdle(handle: string, timeoutMs: number): Promise<{ satisfied: boolean; gone: boolean; raw: unknown }> {
    const result = await this.cli.run(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', String(timeoutMs)], { timeoutMs: timeoutMs + 30_000 });
    const body = isRecord(result.result) ? result.result : {};
    const satisfied = body.satisfied === true;
    const gone = !result.ok && /not_found|no terminal|exited/i.test(result.errorText);
    return { satisfied, gone, raw: result.result };
  }

  async terminalShow(handle: string): Promise<TerminalInfo> {
    const result = expectOk(await this.cli.run(['terminal', 'show', '--terminal', handle]), ErrorCodes.reconcile_failed, 'terminal show');
    const terminal = isRecord(result.terminal) ? result.terminal : result;
    const status = pickString(terminal, ['status']);
    return { handle: pickString(terminal, ['handle']) ?? handle, ...(status ? { status } : {}), raw: result };
  }

  async terminalClose(handle: string): Promise<TerminalInfo> {
    const result = expectOk(await this.cli.run(['terminal', 'close', '--terminal', handle]), ErrorCodes.cancel_unproven, 'terminal close');
    const terminal = isRecord(result.terminal) ? result.terminal : result;
    const status = pickString(terminal, ['status']);
    return { handle: pickString(terminal, ['handle']) ?? handle, ...(status ? { status } : {}), raw: result };
  }
}
