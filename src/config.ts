import { BridgeError, ErrorCodes } from './errors.js';
import { isAbsolute, resolve } from 'node:path';
import { loadCoordinationRules } from './coordination-rules.js';
import { readHostSourceEnv, type HostSourceSnapshot } from './source-routing.js';

export type WorktreeMode = 'per-session' | 'existing' | 'child';
export type Surface = 'chat' | 'terminal';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type Target = 'agent' | 'bot-chat';
export type BotChatMode = 'per-session' | 'coordinator' | 'source-scoped';
export const CHAT_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export type CoordinatorRoute = ({ chatId: string; title?: never } | { title: string; chatId?: never })
  & { root: string; rulesHash: string };
export interface SourceScopedRoute {
  root: string;
  rulesHash: string;
  botmuxBin: string;
  lockWaitS: number;
}

export interface Config {
  orcaBin: string;
  environment: string;
  stateDir: string;
  target: Target;
  botChatMode: BotChatMode;
  botName?: string;
  agent: string;
  surface: Surface;
  worktreeMode: WorktreeMode;
  parentWorktree?: string;
  baseBranch?: string;
  waitTimeoutS: number;
  maxTurnWaitS: number;
  pollMs: number;
  progressPollMs: number;
  drainTimeoutS: number;
  logLevel: LogLevel;
  cliTimeoutMs: number;
  coordinator?: CoordinatorRoute;
  sourceScoped?: SourceScopedRoute;
  coordinatorRules?: string;
  coordinatorLockWaitS: number;
  /** Documented host-injected source env (`BOTMUX_*`), when the provider runs
   * inside a botmux session. Never used to override the live interaction context. */
  hostSource?: HostSourceSnapshot;
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function intFromEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BridgeError(ErrorCodes.config_invalid, `${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function enumFromEnv<T extends string>(env: NodeJS.ProcessEnv, key: string, allowed: readonly T[], fallback: T): T {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new BridgeError(ErrorCodes.config_invalid, `${key} must be one of ${allowed.join(', ')}`);
  }
  return raw as T;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { coordinationRulesPath?: URL | string } = {},
): Config {
  const home = env.HOME ?? '';
  const defaultStateDir = home ? `${home}/.local/state/botmux-orca-bridge` : '.botmux-orca-bridge-state';
  const parentWorktree = env.ORCA_BRIDGE_PARENT_WORKTREE?.trim() || undefined;
  const baseBranch = env.ORCA_BRIDGE_BASE_BRANCH?.trim() || undefined;
  const target = enumFromEnv(env, 'ORCA_BRIDGE_TARGET', ['agent', 'bot-chat'] as const, 'agent');
  const botName = env.ORCA_BRIDGE_BOT?.trim() || undefined;
  if (target === 'bot-chat' && !botName) {
    throw new BridgeError(ErrorCodes.config_invalid, 'ORCA_BRIDGE_BOT is required when ORCA_BRIDGE_TARGET=bot-chat');
  }
  const botChatMode = enumFromEnv(env, 'ORCA_BRIDGE_BOT_CHAT_MODE', ['per-session', 'coordinator', 'source-scoped'] as const, 'per-session');
  const stateDir = env.ORCA_BRIDGE_STATE_DIR?.trim() || defaultStateDir;
  let coordinator: Config['coordinator'];
  let sourceScoped: Config['sourceScoped'];
  let coordinatorRules: string | undefined;
  if (botChatMode === 'coordinator') {
    if (target !== 'bot-chat') throw new BridgeError(ErrorCodes.config_invalid, 'coordinator mode requires bot-chat');
    const chatId = env.ORCA_BRIDGE_COORDINATOR_CHAT?.trim() ?? '';
    const title = env.ORCA_BRIDGE_COORDINATOR_CHAT_TITLE?.trim() ?? '';
    if (Boolean(chatId) === Boolean(title) || (chatId && !CHAT_UUID.test(chatId)) || /[\r\n]/.test(title)) {
      throw new BridgeError(ErrorCodes.config_invalid, 'coordinator mode requires exactly one of ORCA_BRIDGE_COORDINATOR_CHAT (UUID) or ORCA_BRIDGE_COORDINATOR_CHAT_TITLE (single line)');
    }
    const root = env.ORCA_BRIDGE_COORDINATOR_ROOT?.trim() ?? '';
    if (!isAbsolute(root) || !isAbsolute(stateDir) || resolve(stateDir) === resolve(defaultStateDir)) {
      throw new BridgeError(ErrorCodes.config_invalid, 'coordinator mode requires an absolute coordinator root and an explicit independent state directory');
    }
    const rules = loadCoordinationRules(options.coordinationRulesPath);
    coordinator = { ...(chatId ? { chatId: chatId.toLowerCase() } : { title }), root: resolve(root), rulesHash: rules.hash };
    coordinatorRules = rules.text;
  }
  if (botChatMode === 'source-scoped') {
    if (target !== 'bot-chat') throw new BridgeError(ErrorCodes.config_invalid, 'source-scoped mode requires bot-chat');
    const root = env.ORCA_BRIDGE_SOURCE_ROOT?.trim() ?? '';
    if (!isAbsolute(root) || !isAbsolute(stateDir) || resolve(stateDir) === resolve(defaultStateDir)) {
      throw new BridgeError(ErrorCodes.config_invalid, 'source-scoped mode requires an absolute source root and an explicit independent state directory');
    }
    const rules = loadCoordinationRules(options.coordinationRulesPath);
    sourceScoped = {
      root: resolve(root),
      rulesHash: rules.hash,
      botmuxBin: env.ORCA_BRIDGE_BOTMUX_BIN?.trim() || 'botmux',
      lockWaitS: intFromEnv(env, 'ORCA_BRIDGE_SOURCE_LOCK_WAIT_S', 60, 1, 86400),
    };
    coordinatorRules = rules.text;
  }
  const worktreeMode = enumFromEnv(env, 'ORCA_BRIDGE_WORKTREE_MODE', ['per-session', 'existing', 'child'] as const, 'per-session');
  if (worktreeMode === 'child' && !parentWorktree) {
    throw new BridgeError(ErrorCodes.config_invalid, 'ORCA_BRIDGE_PARENT_WORKTREE is required when ORCA_BRIDGE_WORKTREE_MODE=child');
  }
  const hostSource = readHostSourceEnv(env);
  return {
    orcaBin: env.ORCA_BIN?.trim() || 'orca',
    environment: env.ORCA_ENVIRONMENT?.trim() || 'local',
    stateDir,
    target,
    botChatMode,
    ...(botName ? { botName } : {}),
    agent: env.ORCA_BRIDGE_AGENT?.trim() || 'codex',
    surface: enumFromEnv(env, 'ORCA_BRIDGE_SURFACE', ['chat', 'terminal'] as const, 'chat'),
    worktreeMode,
    ...(parentWorktree ? { parentWorktree } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    waitTimeoutS: intFromEnv(env, 'ORCA_BRIDGE_WAIT_TIMEOUT_S', 60, 1, 600),
    maxTurnWaitS: intFromEnv(env, 'ORCA_BRIDGE_MAX_TURN_WAIT_S', 1800, 1, 86400),
    pollMs: intFromEnv(env, 'ORCA_BRIDGE_POLL_MS', 1000, 50, 60000),
    progressPollMs: intFromEnv(env, 'ORCA_BRIDGE_PROGRESS_POLL_MS', 3000, 0, 600000),
    drainTimeoutS: intFromEnv(env, 'ORCA_BRIDGE_DRAIN_TIMEOUT_S', 12, 1, 3600),
    logLevel: enumFromEnv(env, 'ORCA_BRIDGE_LOG_LEVEL', LOG_LEVELS, 'info'),
    cliTimeoutMs: intFromEnv(env, 'ORCA_BRIDGE_CLI_TIMEOUT_MS', 120000, 1000, 600000),
    coordinatorLockWaitS: intFromEnv(env, 'ORCA_BRIDGE_COORDINATOR_LOCK_WAIT_S', 60, 1, 86400),
    ...(coordinator ? { coordinator } : {}),
    ...(sourceScoped ? { sourceScoped } : {}),
    ...(coordinatorRules !== undefined ? { coordinatorRules } : {}),
    ...(hostSource ? { hostSource } : {}),
  };
}
