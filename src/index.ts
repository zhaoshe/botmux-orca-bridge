import { createInterface } from 'node:readline';
import { loadConfig } from './config.js';
import { BridgeError } from './errors.js';
import { Logger } from './log.js';
import { BotmuxContextClient } from './botmux/context.js';
import { OrcaAdapter } from './orca/adapter.js';
import { OrcaCli } from './orca/cli.js';
import { failureEvent, parseCommandLine } from './protocol/validate.js';
import type { Event } from './protocol/types.js';
import { SessionController } from './session.js';
import { StateStore } from './state/store.js';

function writeEvent(event: Event): void {
  // stdout carries nothing but protocol lines; ordering is preserved by the stream.
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ level: 'error', message })}\n`);
    process.exit(1);
  }
  const logger = new Logger(config.logLevel);
  const store = new StateStore(config.stateDir);
  store.init();
  const cli = new OrcaCli({ bin: config.orcaBin, timeoutMs: config.cliTimeoutMs, logger });
  const adapter = new OrcaAdapter(cli, {
    agent: config.agent,
    surface: config.surface,
    worktreeMode: config.worktreeMode,
    ...(config.parentWorktree ? { parentWorktree: config.parentWorktree } : {}),
    ...(config.baseBranch ? { baseBranch: config.baseBranch } : {}),
    waitTimeoutS: config.waitTimeoutS,
    pollMs: config.pollMs,
  });
  const botmux = config.sourceScoped
    ? new BotmuxContextClient({
        bin: config.sourceScoped.botmuxBin,
        timeoutMs: Math.min(config.cliTimeoutMs, 20_000),
        logger,
      })
    : undefined;
  const controller = new SessionController({ adapter, store, config, logger, emit: writeEvent, ...(botmux ? { botmux } : {}) });

  process.stdout.on('error', (error) => {
    logger.error('stdout failed; exiting', { message: error.message });
    process.exit(1);
  });

  let queue: Promise<void> = Promise.resolve();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (line.trim().length === 0) return;
    const parsed = parseCommandLine(line);
    if (!parsed.ok) {
      logger.warn('rejected command', { code: parsed.code, message: parsed.message });
      if (parsed.requestId) {
        writeEvent(failureEvent({
          requestId: parsed.requestId,
          code: parsed.code,
          message: parsed.message,
          status: 'failed',
          retryable: false,
        }));
      }
      return;
    }
    queue = queue
      .then(() => controller.handle(parsed.command))
      .catch((error: unknown) => {
        logger.error('command handler crashed', { message: error instanceof Error ? error.message : String(error) });
      });
  });

  await new Promise<void>((resolve) => lines.on('close', resolve));
  await queue;
}

main().catch((error: unknown) => {
  const message = error instanceof BridgeError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', message })}\n`);
  process.exitCode = 1;
});
