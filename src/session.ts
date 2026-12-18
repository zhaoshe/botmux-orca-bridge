import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import { BridgeError, ErrorCodes } from './errors.js';
import type { Config } from './config.js';
import type { Logger } from './log.js';
import { terminalStopped, type OrcaAdapter, type LaunchResult } from './orca/adapter.js';
import {
  failureEvent,
  finalEvent,
  helloEvent,
  readyEvent,
  statusEvent,
  capabilitiesFor,
} from './protocol/validate.js';
import type { BackendState, Command, Event } from './protocol/types.js';
import { contentHash, type SessionState } from './state/store.js';

const execFileAsync = promisify(execFile);

interface ActiveTurn {
  turnId: string;
  /** Set before the close attempt so the turn ends as cancelled even if the
   * close races the in-flight send or wait. The wait itself is not aborted
   * until the close receipt proves the stop. */
  cancelIntent: boolean;
  cancelled: boolean;
  abandoned: boolean;
  abort: AbortController;
  done: Promise<void>;
}

export interface SessionControllerDeps {
  adapter: OrcaAdapter;
  store: { load(id: string): SessionState | undefined; save(state: SessionState): void };
  config: Config;
  logger: Logger;
  emit: (event: Event) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function slugFor(sessionId: string, generation = 1): string {
  const base = sessionId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'session';
  let hash = 0;
  for (const char of sessionId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return generation > 1 ? `${base}-${hash.toString(36)}-g${generation}` : `${base}-${hash.toString(36)}`;
}

function normalizeChatHandle(handle: string): string {
  return handle.startsWith('orca_session_id:') ? handle : `orca_session_id:${handle}`;
}

function retryIdFromError(text: string, flag: '--retry-launch' | '--retry-request'): string | undefined {
  const match = new RegExp(`${flag}\\s+([A-Za-z0-9][A-Za-z0-9._:-]{0,127})`).exec(text);
  return match?.[1];
}

function longestPrefix<T extends { path: string }>(rows: T[], target: string): T | undefined {
  let best: T | undefined;
  for (const row of rows) {
    const path = row.path.endsWith('/') && row.path.length > 1 ? row.path.slice(0, -1) : row.path;
    if (target === path || target.startsWith(`${path}/`)) {
      if (!best || path.length > best.path.length) best = row;
    }
  }
  return best;
}

export class SessionController {
  private state: SessionState | undefined;
  private activeTurn: ActiveTurn | undefined;

  constructor(private readonly deps: SessionControllerDeps) {}

  async handle(command: Command): Promise<void> {
    switch (command.type) {
      case 'hello': return this.onHello(command);
      case 'start': return this.onStart(command.requestId, command.sessionId, command.cwd);
      case 'resume': return this.onResume(command);
      case 'turn': return this.onTurn(command.requestId, command.turnId, command.content);
      case 'cancel': return this.onCancel(command.requestId);
      case 'detach': return this.onDetach(command.requestId);
      case 'reattach': return this.onReattach(command.requestId);
      case 'status': return this.onStatus(command.requestId);
    }
  }

  private save(state: SessionState): void {
    this.deps.store.save(state);
  }

  private toBackendState(state: SessionState): BackendState {
    const providerState: Record<string, string> = {
      worktreeId: state.worktreeId ?? '',
      worktreePath: state.worktreePath ?? '',
      surface: state.actualSurface ?? state.surface,
      agent: state.agent,
    };
    if (state.branch) providerState.branch = state.branch;
    if (state.orcaTerminalHandle) providerState.terminalHandle = state.orcaTerminalHandle;
    const backend: BackendState = {
      version: 1,
      provider: 'orca',
      generation: state.generation,
      providerState,
    };
    if (state.remoteSessionId) backend.remoteSessionId = state.remoteSessionId;
    if (state.orcaSessionId) backend.agentThreadId = state.orcaSessionId;
    return backend;
  }

  private currentState(): BackendState | undefined {
    return this.state ? this.toBackendState(this.state) : undefined;
  }

  private fail(input: { requestId?: string; turnId?: string; code: keyof typeof ErrorCodes; message: string; status?: 'failed' | 'ambiguous' | 'cancelled'; retryable?: boolean }): void {
    this.deps.emit(failureEvent({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      code: ErrorCodes[input.code],
      message: input.message,
      status: input.status ?? 'failed',
      retryable: input.retryable ?? false,
    }));
  }

  private failFrom(error: unknown, requestId?: string, turnId?: string): void {
    if (error instanceof BridgeError) {
      this.fail({ ...(requestId ? { requestId } : {}), ...(turnId ? { turnId } : {}), code: error.code as keyof typeof ErrorCodes, message: error.message, status: error.failureStatus, retryable: error.retryable });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.deps.logger.error('unexpected error', { message });
    this.fail({ ...(requestId ? { requestId } : {}), ...(turnId ? { turnId } : {}), code: 'internal_error', message });
  }

  private onHello(command: Extract<Command, { type: 'hello' }>): void {
    const capabilities = capabilitiesFor(this.deps.config.surface);
    const missing = command.requiredCapabilities.filter((capability) => !capabilities.includes(capability));
    if (missing.length > 0) {
      this.deps.logger.warn('host requires capabilities this provider does not advertise', { missing });
    }
    this.deps.emit(helloEvent(command.requestId, capabilities));
  }

  // ---------------------------------------------------------------- start

  private async onStart(requestId: string, sessionId: string, cwd: string): Promise<void> {
    try {
      if (this.state && this.state.botmuxSessionId !== sessionId) {
        throw new BridgeError(ErrorCodes.session_conflict, 'this provider process already serves another session');
      }
      const existing = this.state ?? this.deps.store.load(sessionId);
      if (existing) {
        this.state = existing;
        await this.recoverStart(requestId);
        return;
      }
      const { repoId, repoKind } = await this.resolveRepo(cwd);
      const state: SessionState = {
        version: 1,
        botmuxSessionId: sessionId,
        cwd,
        repoId,
        repoKind,
        worktreeMode: this.deps.config.worktreeMode,
        agent: this.deps.config.agent,
        surface: this.deps.config.surface,
        generation: 1,
        launchAttempts: 0,
        status: 'starting',
        updatedAt: new Date().toISOString(),
      };
      this.state = state;
      this.save(state);
      await this.launchAndReady(requestId, state, false);
    } catch (error) {
      this.failFrom(error, requestId);
    }
  }

  private async recoverStart(requestId: string): Promise<void> {
    const state = this.state;
    if (!state) throw new BridgeError(ErrorCodes.internal_error, 'no state to recover');
    if (state.status !== 'starting') {
      // A previous start already reached ready; re-announce it instead of creating anything.
      const verified = await this.verifyRemote(state);
      if (!verified.ok) throw new BridgeError(ErrorCodes.remote_gone, verified.detail);
      this.deps.emit(readyEvent(requestId, this.toBackendState(state)));
      return;
    }
    if (state.worktreeId || state.orcaSessionId || state.orcaTerminalHandle) {
      const verified = await this.verifyRemote(state);
      if (!verified.ok) throw new BridgeError(ErrorCodes.remote_gone, verified.detail);
      state.status = 'ready';
      this.save(state);
      this.deps.emit(readyEvent(requestId, this.toBackendState(state)));
      return;
    }
    // The previous launch reply was lost. Adopt by name before creating anything.
    if (state.repoKind === 'git' && (state.worktreeMode === 'per-session' || state.worktreeMode === 'child')) {
      const adopted = await this.adoptWorktreeByName(state);
      if (adopted) {
        this.deps.emit(readyEvent(requestId, this.toBackendState(state)));
        return;
      }
    }
    if (state.worktreeMode === 'existing' && !state.launchOperationId) {
      // No name to adopt by and no receipt to replay: a second launch could
      // duplicate the session, so refuse and let a person inspect Orca.
      throw new BridgeError(ErrorCodes.reconcile_failed, 'the previous launch reply was lost without a retry id; inspect the Orca workspace and session before starting again', { status: 'ambiguous' });
    }
    await this.launchAndReady(requestId, state, Boolean(state.launchOperationId));
  }

  private async adoptWorktreeByName(state: SessionState): Promise<boolean> {
    const rows = await this.deps.adapter.listWorktrees(state.repoId);
    const name = slugFor(state.botmuxSessionId, state.generation);
    const row = rows.find((candidate) => candidate.id.endsWith(`/${name}`) || candidate.path.endsWith(`/${name}`));
    if (!row) return false;
    const agents = await this.deps.adapter.listAgents(row.id);
    const agent = agents.find((candidate) => candidate.agent === state.agent);
    state.worktreeId = row.id;
    state.worktreePath = row.path;
    if (row.branch) state.branch = row.branch;
    state.remoteSessionId = this.remoteSessionIdFor(row.id, row.instanceId);
    if (agent?.orcaSessionId) {
      state.orcaSessionId = agent.orcaSessionId;
      state.actualSurface = agent.kind === 'terminal' ? 'terminal' : 'chat';
      if (agent.terminalHandle) state.orcaTerminalHandle = agent.terminalHandle;
    } else {
      state.actualSurface = state.surface;
    }
    state.status = 'ready';
    this.save(state);
    this.deps.logger.info('adopted worktree created by a lost launch', { worktreeId: row.id });
    return true;
  }

  private remoteSessionIdFor(worktreeId: string, instanceId?: string): string {
    const candidate = instanceId && instanceId.length <= 256 ? instanceId : worktreeId;
    if (candidate.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(candidate)) return candidate;
    return `wt-${contentHash(candidate)}`;
  }

  private async launchAndReady(requestId: string, state: SessionState, retry: boolean): Promise<void> {
    state.launchAttempts += 1;
    this.save(state);
    let result: LaunchResult;
    try {
      if ((state.worktreeMode === 'per-session' || state.worktreeMode === 'child') && state.repoKind === 'git') {
        result = await this.deps.adapter.createWorktree({
          repoId: state.repoId ?? '',
          name: slugFor(state.botmuxSessionId, state.generation),
          ...(retry && state.launchOperationId ? { retryLaunch: state.launchOperationId } : {}),
          ...(state.worktreeMode === 'child' && this.deps.config.parentWorktree ? { parentWorktree: this.deps.config.parentWorktree } : {}),
        });
      } else {
        const selector = `path:${state.cwd}`;
        result = await this.deps.adapter.launchAgent({
          worktreeSelector: selector,
          ...(retry && state.launchOperationId ? { retryLaunch: state.launchOperationId } : {}),
        });
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const retryLaunch = retryIdFromError(text, '--retry-launch');
      if (retryLaunch) {
        state.launchOperationId = retryLaunch;
        this.save(state);
      }
      throw error;
    }
    await this.recordLaunch(state, result);
    state.status = 'ready';
    this.save(state);
    this.deps.emit(readyEvent(requestId, this.toBackendState(state)));
  }

  private async recordLaunch(state: SessionState, result: LaunchResult): Promise<void> {
    state.actualSurface = result.outcomeKind;
    if (result.worktreeId) state.worktreeId = result.worktreeId;
    if (result.worktreePath) state.worktreePath = result.worktreePath;
    if (result.branch) state.branch = result.branch;
    if (!state.worktreeId || !state.remoteSessionId) {
      const identity = await this.resolveWorktreeIdentity(result.worktreePath ?? state.cwd);
      if (!state.worktreeId && identity?.id) state.worktreeId = identity.id;
      if (!state.branch && identity?.branch) state.branch = identity.branch;
      if (identity) state.remoteSessionId = this.remoteSessionIdFor(identity.id, identity.instanceId);
    } else {
      state.remoteSessionId = this.remoteSessionIdFor(state.worktreeId);
    }
    if (result.outcomeKind === 'chat') {
      state.orcaSessionId = normalizeChatHandle(result.handle);
    } else {
      state.orcaTerminalHandle = result.handle;
    }
    if (result.detail) this.deps.logger.info('orca launch receipt', { detail: result.detail });
  }

  private async resolveRepo(cwd: string): Promise<{ repoId: string; repoKind: 'git' | 'folder' }> {
    const repos = await this.deps.adapter.listRepos();
    const match = longestPrefix(repos, cwd);
    if (match) return { repoId: match.id, repoKind: match.kind };
    const root = await this.gitToplevel(cwd);
    if (root) {
      const repo = await this.deps.adapter.addRepo(root, 'git');
      return { repoId: repo.id, repoKind: 'git' };
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(cwd).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) throw new BridgeError(ErrorCodes.repo_resolve_failed, `cwd is not a directory: ${cwd}`);
    const repo = await this.deps.adapter.addRepo(cwd, 'folder');
    return { repoId: repo.id, repoKind: 'folder' };
  }

  private async gitToplevel(cwd: string): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 15_000 });
      const root = stdout.trim();
      return root.length > 0 ? root : undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveWorktreeIdentity(path: string): Promise<{ id: string; instanceId?: string; branch?: string } | undefined> {
    const rows = await this.deps.adapter.listWorktrees();
    const row = longestPrefix(rows, path);
    if (!row) return undefined;
    return { id: row.id, ...(row.instanceId ? { instanceId: row.instanceId } : {}), ...(row.branch ? { branch: row.branch } : {}) };
  }

  // ---------------------------------------------------------------- resume

  private async onResume(command: Extract<Command, { type: 'resume' }>): Promise<void> {
    const { requestId, sessionId, state: hostState } = command;
    try {
      const mode = command.resumeMode ?? 'reattach';
      if (mode === 'orphan-reconcile') {
        throw new BridgeError(ErrorCodes.state_mismatch, 'orphan-reconcile is not supported by this provider');
      }
      if (this.state && this.state.botmuxSessionId !== sessionId) {
        throw new BridgeError(ErrorCodes.session_conflict, 'this provider process already serves another session');
      }
      const state = this.state ?? this.deps.store.load(sessionId);
      if (!state) throw new BridgeError(ErrorCodes.state_mismatch, 'no persisted state for this session; refusing to guess');
      this.state = state;
      if (hostState.generation !== state.generation) {
        throw new BridgeError(ErrorCodes.state_mismatch, `host generation ${hostState.generation} does not match persisted generation ${state.generation}`);
      }
      if (hostState.remoteSessionId !== state.remoteSessionId || hostState.agentThreadId !== state.orcaSessionId) {
        throw new BridgeError(ErrorCodes.state_mismatch, 'host lineage does not match persisted lineage');
      }
      if (mode === 'rebuild') {
        await this.rebuild(requestId, state);
        return;
      }
      const verified = await this.verifyRemote(state);
      if (mode === 'close-control') {
        state.controlOnly = true;
        state.remoteGone = !verified.ok;
        state.status = 'ready';
        this.save(state);
        this.deps.emit(readyEvent(requestId, this.toBackendState(state)));
        return;
      }
      if (!verified.ok) throw new BridgeError(ErrorCodes.remote_gone, verified.detail);
      state.status = 'ready';
      state.remoteGone = false;
      this.save(state);
      const recovered = state.lastTurn && state.lastTurn.requestId && state.lastTurn.phase === 'waiting'
        ? { turnId: state.lastTurn.turnId, generation: state.generation }
        : undefined;
      this.deps.emit(readyEvent(requestId, this.toBackendState(state), recovered));
      if (recovered) void this.resumeRecoveredTurn(state);
    } catch (error) {
      this.failFrom(error, requestId);
    }
  }

  private async rebuild(requestId: string, state: SessionState): Promise<void> {
    state.generation += 1;
    state.launchAttempts = 0;
    delete state.launchOperationId;
    delete state.orcaSessionId;
    delete state.orcaTerminalHandle;
    delete state.worktreeId;
    delete state.remoteSessionId;
    delete state.lastTurn;
    state.status = 'starting';
    this.save(state);
    await this.launchAndReady(requestId, state, false);
  }

  private async resumeRecoveredTurn(state: SessionState): Promise<void> {
    const turn = state.lastTurn;
    if (!turn?.requestId) return;
    const active: ActiveTurn = { turnId: turn.turnId, cancelIntent: false, cancelled: false, abandoned: false, abort: new AbortController(), done: Promise.resolve() };
    active.done = this.runTurn(active, turn.turnId, turn.requestId, true);
    this.activeTurn = active;
  }

  private async verifyRemote(state: SessionState): Promise<{ ok: boolean; detail: string }> {
    if (state.remoteGone) return { ok: false, detail: 'remote resource was already recorded as gone' };
    if (state.worktreeId) {
      const rows = await this.deps.adapter.listWorktrees(state.repoId);
      if (!rows.some((row) => row.id === state.worktreeId)) {
        return { ok: false, detail: `worktree ${state.worktreeId} is no longer registered in Orca` };
      }
    }
    if (state.orcaSessionId) {
      const shown = await this.deps.adapter.agentShow(state.orcaSessionId);
      if (shown.places.length === 0) return { ok: false, detail: `Orca session ${state.orcaSessionId} is closed` };
    } else if (state.orcaTerminalHandle) {
      const info = await this.deps.adapter.terminalShow(state.orcaTerminalHandle);
      // A sleeping terminal is still resumable; only an orphaned one is gone.
      if (info.orphaned === true) return { ok: false, detail: `terminal ${state.orcaTerminalHandle} is orphaned` };
    } else {
      return { ok: false, detail: 'state names neither an Orca session nor a terminal' };
    }
    return { ok: true, detail: '' };
  }

  // ---------------------------------------------------------------- turn

  private async onTurn(requestId: string, turnId: string, content: string): Promise<void> {
    const state = this.state;
    if (!state) {
      this.fail({ requestId, turnId, code: 'not_ready', message: 'no session has been started' });
      return;
    }
    if (state.controlOnly) {
      this.fail({ requestId, turnId, code: 'close_control', message: 'session was resumed only to run cancel' });
      return;
    }
    if (state.status !== 'ready' || this.activeTurn) {
      this.fail({ requestId, turnId, code: 'busy', message: 'another turn is still active' });
      return;
    }
    const pending = state.lastTurn;
    const hash = contentHash(content);
    if (pending && pending.turnId === turnId) {
      if (pending.contentHash !== hash) {
        this.fail({ requestId, turnId, code: 'state_mismatch', message: 'a retried turn must carry the same content', status: 'ambiguous' });
        return;
      }
      // A retry of the same turn either replays the send or re-waits on the
      // saved request; it never sends again.
      if (pending.phase === 'sending' && !pending.retryRequestId) {
        this.fail({
          requestId,
          turnId,
          code: 'send_failed',
          message: 'the previous attempt may already have been accepted and Orca gave no retry id; send a new message instead of retrying this turn',
          status: 'ambiguous',
        });
        return;
      }
      if (pending.phase !== 'sending' && !(pending.phase === 'waiting' && pending.requestId)) {
        this.fail({ requestId, turnId, code: 'busy', message: 'the previous attempt of this turn has not settled yet', status: 'ambiguous' });
        return;
      }
    } else {
      if (pending && pending.phase !== 'reading') {
        this.deps.logger.warn('previous turn never reached a terminal state; replacing it', { turnId: pending.turnId });
      }
      state.lastTurn = { turnId, phase: 'ack', contentHash: hash, attempts: 0, startedAt: new Date().toISOString() };
    }
    state.status = 'busy';
    this.save(state);
    // The busy ACK is only sent once the turn is durably recorded.
    this.deps.emit(statusEvent(requestId, 'busy', this.toBackendState(state)));
    const active: ActiveTurn = { turnId, cancelIntent: false, cancelled: false, abandoned: false, abort: new AbortController(), done: Promise.resolve() };
    this.activeTurn = active;
    const rewait = pending && pending.turnId === turnId && pending.phase === 'waiting' ? pending.requestId : undefined;
    active.done = this.runTurn(active, turnId, rewait, false, rewait ? undefined : content);
  }

  private async runTurn(active: ActiveTurn, turnId: string, knownRequestId: string | undefined, recovered: boolean, content?: string): Promise<void> {
    const state = this.state;
    if (!state) return;
    try {
      let requestId = knownRequestId;
      if (!requestId) {
        if (content === undefined) throw new BridgeError(ErrorCodes.internal_error, 'turn content missing');
        requestId = await this.submitTurn(state, turnId, content);
      }
      const reply = await this.awaitReply(state, requestId, active.abort.signal);
      if (active.cancelled || active.abandoned) return;
      delete state.lastTurn;
      state.status = 'ready';
      this.save(state);
      this.deps.emit(finalEvent(turnId, reply, this.toBackendState(state)));
    } catch (error) {
      if (active.cancelIntent) {
        // The close raced this turn's in-flight call, or the abort ended it;
        // either way the user asked to cancel, so the turn ends as cancelled.
        delete state.lastTurn;
        this.save(state);
        if (this.activeTurn === active) this.activeTurn = undefined;
        this.fail({ turnId, code: 'cancelled', message: 'turn cancelled', status: 'cancelled' });
        return;
      }
      if (active.cancelled || active.abandoned) return;
      const pending = state.lastTurn;
      const definitive = error instanceof BridgeError && (error.code === ErrorCodes.turn_fenced || error.code === ErrorCodes.turn_refused);
      const sendingRetry = pending && pending.turnId === turnId && pending.phase === 'sending';
      const waitingRetry = pending && pending.turnId === turnId && pending.phase === 'waiting' && pending.requestId && !definitive;
      if (sendingRetry || waitingRetry) {
        // The prompt may already be accepted. Keep the turn so a retry either
        // replays it with the retry id, re-waits on the saved request, or is
        // refused; it is never sent again.
        state.status = 'ready';
        this.save(state);
        if (sendingRetry) {
          this.fail({
            turnId,
            code: 'send_failed',
            message: pending?.retryRequestId
              ? 'Orca accepted the send but the reply was lost; retry this turn to replay it with --retry-request'
              : 'the send outcome is unknown and Orca gave no retry id; send a new message instead of retrying this turn',
            status: 'ambiguous',
            retryable: Boolean(pending?.retryRequestId),
          });
        } else if (error instanceof BridgeError) {
          this.fail({
            turnId,
            code: error.code as keyof typeof ErrorCodes,
            message: `${error.message}; retry this turn to keep waiting on the saved request instead of sending again`,
            status: error.failureStatus,
            retryable: true,
          });
        } else {
          this.failFrom(error, undefined, turnId);
        }
        return;
      }
      delete state.lastTurn;
      state.status = 'ready';
      this.save(state);
      this.failFrom(error, undefined, turnId);
    } finally {
      if (this.activeTurn === active) this.activeTurn = undefined;
    }
  }

  private async submitTurn(state: SessionState, turnId: string, content: string): Promise<string> {
    const turn = state.lastTurn;
    if (!turn || turn.turnId !== turnId) throw new BridgeError(ErrorCodes.internal_error, 'turn bookkeeping is inconsistent');
    turn.phase = 'sending';
    turn.attempts += 1;
    this.save(state);
    try {
      if (state.actualSurface === 'terminal' && state.orcaTerminalHandle) {
      const sent = await this.deps.adapter.terminalSend(state.orcaTerminalHandle, content, {
          waitSubmitS: Math.min(10, this.deps.config.waitTimeoutS),
          ...(turn.retryRequestId ? { retryRequest: turn.retryRequestId } : {}),
        });
      if (sent.requestId) turn.requestId = sent.requestId;
        turn.phase = 'waiting';
        this.save(state);
      return turn.requestId ?? 'terminal';
      }
      if (!state.orcaSessionId) throw new BridgeError(ErrorCodes.not_ready, 'session has no Orca chat id');
      const receipt = await this.deps.adapter.agentSend(state.orcaSessionId, content, turn.retryRequestId);
      turn.requestId = receipt.requestId;
      delete turn.retryRequestId;
      turn.phase = 'waiting';
      this.save(state);
      return receipt.requestId;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const retryRequest = retryIdFromError(text, '--retry-request');
      const ambiguous = error instanceof BridgeError && error.failureStatus === 'ambiguous';
      if (retryRequest) {
        turn.retryRequestId = retryRequest;
        this.save(state);
      } else if (!ambiguous) {
        // Orca refused the send outright, so nothing was accepted and the
        // turn may be discarded.
        delete state.lastTurn;
        this.save(state);
      }
      throw error;
    }
  }

  private async awaitReply(state: SessionState, requestId: string, signal: AbortSignal): Promise<string> {
    const maxWaitMs = this.deps.config.maxTurnWaitS * 1000;
    const deadline = Date.now() + maxWaitMs;
    if (state.actualSurface === 'terminal') {
      const handle = state.orcaTerminalHandle;
      if (!handle) throw new BridgeError(ErrorCodes.not_ready, 'terminal handle missing');
      let idle = false;
      while (Date.now() < deadline) {
        if (signal.aborted) throw new BridgeError(ErrorCodes.cancelled, 'the wait was aborted', { status: 'cancelled' });
        const { satisfied, gone } = await this.deps.adapter.terminalWaitIdle(handle, this.deps.config.waitTimeoutS * 1000, signal);
        if (gone) throw new BridgeError(ErrorCodes.remote_gone, 'the terminal disappeared before the turn finished', { status: 'ambiguous' });
        if (satisfied) {
          idle = true;
          break;
        }
        await sleep(this.deps.config.pollMs);
      }
      if (!idle) {
        throw new BridgeError(ErrorCodes.turn_timeout, 'the terminal never became idle before the wait budget ran out', { status: 'ambiguous', retryable: true });
      }
      const sessionId = await this.resolveTerminalSessionId(state);
      if (!sessionId) throw new BridgeError(ErrorCodes.no_reply, 'terminal agent has not reported a transcript to Orca');
      return this.readReply(sessionId);
    }
    let waitedMs = 0;
    for (;;) {
      if (signal.aborted) throw new BridgeError(ErrorCodes.cancelled, 'the wait was aborted', { status: 'cancelled' });
      const wait = await this.deps.adapter.agentWait(requestId, this.deps.config.waitTimeoutS, signal);
      if (wait.outcome === 'done') break;
      if (wait.outcome === 'timed_out') {
        waitedMs += this.deps.config.waitTimeoutS * 1000;
        if (waitedMs >= maxWaitMs) throw new BridgeError(ErrorCodes.turn_timeout, 'Orca did not finish the turn before the wait budget ran out', { status: 'ambiguous', retryable: true });
        continue;
      }
      if (wait.outcome === 'shared') throw new BridgeError(ErrorCodes.turn_shared, 'the message joined a turn another message opened; the reply cannot be attributed to this turn', { status: 'ambiguous' });
      if (wait.outcome === 'unproven') throw new BridgeError(ErrorCodes.turn_unproven, 'Orca cannot prove which turn handled the message', { status: 'ambiguous' });
      if (wait.outcome === 'fenced') throw new BridgeError(ErrorCodes.turn_fenced, 'the chat conversation was replaced before the turn ran');
      throw new BridgeError(ErrorCodes.turn_refused, 'the agent refused the message before any turn ran');
    }
    return this.readReply(state.orcaSessionId ?? requestId);
  }

  private async resolveTerminalSessionId(state: SessionState): Promise<string | undefined> {
    if (state.orcaSessionId) return state.orcaSessionId;
    if (!state.worktreeId) return undefined;
    // A terminal agent only reports its session id to Orca after its turn,
    // and the agent row carries no terminal handle, so match by kind within
    // the worktree and poll briefly for the report.
    const deadline = Date.now() + Math.max(10_000, this.deps.config.pollMs * 10);
    for (;;) {
      const agents = await this.deps.adapter.listAgents(state.worktreeId);
      const match = agents.find((agent) => agent.kind === 'terminal' && agent.orcaSessionId
        && (!state.orcaTerminalHandle || !agent.terminalHandle || agent.terminalHandle === state.orcaTerminalHandle));
      if (match?.orcaSessionId) {
        state.orcaSessionId = match.orcaSessionId;
        this.save(state);
        return match.orcaSessionId;
      }
      if (Date.now() >= deadline) return undefined;
      await sleep(this.deps.config.pollMs);
    }
  }

  private async readReply(sessionId: string): Promise<string> {
    const read = await this.deps.adapter.agentRead(sessionId, 20);
    if (read.state === 'working') {
      throw new BridgeError(ErrorCodes.turn_unproven, 'Orca still reports the turn as working; refusing to guess a reply', { status: 'ambiguous' });
    }
    const reply = [...read.entries].reverse().find((entry) => entry.role === 'assistant' && typeof entry.text === 'string' && entry.text.trim().length > 0);
    if (!reply?.text) throw new BridgeError(ErrorCodes.no_reply, 'the agent produced no assistant message for this turn');
    return reply.text;
  }

  // ---------------------------------------------------------------- cancel

  private async onCancel(requestId: string): Promise<void> {
    const state = this.state;
    if (!state) {
      this.fail({ requestId, code: 'not_ready', message: 'no session has been started' });
      return;
    }
    const active = this.activeTurn;
    if (state.actualSurface !== 'terminal' || !state.orcaTerminalHandle) {
      this.fail({ requestId, code: 'cancel_unsupported', message: 'Orca\'s public CLI cannot prove a stop for a chat turn; cancel is only offered for terminal sessions' });
      return;
    }
    try {
      // Record the intent first so a turn that ends during the close still
      // reports cancelled; nothing is aborted until the receipt proves it.
      if (active) active.cancelIntent = true;
      const closed = await this.deps.adapter.terminalClose(state.orcaTerminalHandle);
      if (!terminalStopped(closed)) {
        if (active) active.cancelIntent = false;
        throw new BridgeError(ErrorCodes.cancel_unproven, `terminal close did not prove a stop (ptyKilled=${String(closed.ptyKilled)}${closed.ptyStopVerdict ? `, verdict=${closed.ptyStopVerdict}` : ''})`, { status: 'ambiguous' });
      }
      if (active && this.activeTurn === active) {
        active.cancelled = true;
        active.abandoned = true;
        active.abort.abort();
      }
      // Auxiliary only: the close receipt above is the stop evidence.
      try {
        const shown = await this.deps.adapter.terminalShow(state.orcaTerminalHandle);
        this.deps.logger.info('terminal show after close', { connected: shown.connected, writable: shown.writable, orphaned: shown.orphaned });
      } catch (error) {
        this.deps.logger.warn('terminal show after close failed; close receipt already proved the stop', { message: error instanceof Error ? error.message : String(error) });
      }
      state.status = 'closed';
      state.remoteGone = true;
      delete state.lastTurn;
      this.save(state);
      // The turn itself emits the cancelled terminal event once its in-flight
      // call settles; cancel only proves the stop and closes the session.
      this.deps.emit(statusEvent(requestId, 'closed', this.toBackendState(state)));
    } catch (error) {
      this.failFrom(error, requestId);
    }
  }

  // ---------------------------------------------------------------- detach / reattach / status

  private async onDetach(requestId: string): Promise<void> {
    const state = this.state;
    if (!state) {
      this.fail({ requestId, code: 'not_ready', message: 'no session has been started' });
      return;
    }
    const active = this.activeTurn;
    if (active) {
      await Promise.race([active.done, sleep(this.deps.config.drainTimeoutS * 1000)]);
      if (this.activeTurn === active) {
        active.abort.abort();
        active.abandoned = true;
        this.activeTurn = undefined;
        this.deps.logger.warn('detach drain timed out; the local wait was aborted and the in-flight turn will not report a final', { turnId: active.turnId });
      }
    }
    state.status = 'detached';
    this.save(state);
    this.deps.emit(statusEvent(requestId, 'detached', this.toBackendState(state)));
  }

  private async onReattach(requestId: string): Promise<void> {
    const state = this.state;
    if (!state) {
      this.fail({ requestId, code: 'not_ready', message: 'no session has been started' });
      return;
    }
    try {
      if (state.status === 'closed') throw new BridgeError(ErrorCodes.remote_gone, 'the session was closed by cancel');
      const verified = await this.verifyRemote(state);
      if (!verified.ok) throw new BridgeError(ErrorCodes.remote_gone, verified.detail);
      state.status = 'ready';
      this.save(state);
      this.deps.emit(statusEvent(requestId, 'ready', this.toBackendState(state)));
    } catch (error) {
      this.failFrom(error, requestId);
    }
  }

  private onStatus(requestId: string): void {
    const state = this.state;
    if (!state) {
      this.fail({ requestId, code: 'not_ready', message: 'no session has been started' });
      return;
    }
    this.deps.emit(statusEvent(requestId, state.status, this.toBackendState(state)));
  }
}
