import type { LogLevel } from './config.js';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Stderr-only logger. stdout is reserved for the JSONL protocol. */
export class Logger {
  constructor(private readonly level: LogLevel) {}

  log(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...fields });
    try {
      process.stderr.write(`${line}\n`);
    } catch {
      // stderr is best effort; never let logging break the protocol loop
    }
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.log('debug', message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.log('info', message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.log('warn', message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.log('error', message, fields);
  }
}
