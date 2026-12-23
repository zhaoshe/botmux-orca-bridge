import type { Logger } from './log.js';
import type { ReadEntry, ReadTool } from './orca/adapter.js';
import { renderAgentEntry } from './transcript.js';

/** Per-turn progress limits: stop streaming once either budget is exhausted. */
export const PROGRESS_MAX_BYTES = 64 * 1024;
export const PROGRESS_MAX_ENTRIES = 100;

/** Progress events are complete updates on the bridge side. Terminate each
 * event at a line boundary so stream consumers that concatenate chunks never
 * join two updates; preserve content and any existing trailing newlines. */
export function formatProgressEventContent(content: string): string {
  return content.endsWith('\n') ? content : `${content}\n`;
}

function toolsEqual(a: readonly ReadTool[] | undefined, b: readonly ReadTool[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]?.name !== right[i]?.name || left[i]?.state !== right[i]?.state) return false;
  }
  return true;
}

export function entriesEqual(a: ReadEntry, b: ReadEntry): boolean {
  return a.kind === b.kind
    && a.role === b.role
    && a.text === b.text
    && a.name === b.name
    && a.state === b.state
    && a.pending === b.pending
    && a.shortened === b.shortened
    && toolsEqual(a.tools, b.tools);
}

/** Protocol-v1 turns already have a structured progress channel. Keep the
 * transcript poller as a fallback for visible assistant text, but never turn
 * the injected user prompt, tool-state lines, or the final sentinel into card
 * progress. */
export function isBotChatProgressEntry(entry: ReadEntry): boolean {
  if (entry.kind !== 'message' || entry.role !== 'assistant') return false;
  const text = entry.text?.trim() ?? '';
  return text.length > 0 && text !== 'BOTMUX_NOTHING_TO_SEND';
}

/** Entries after `previous`, tolerating the newest-N window sliding.
 * `agent read --limit 100` drops the oldest entries as the chat grows, so the
 * overlap is the longest suffix of `previous` that is a prefix of `current`. */
export function newEntriesSince(previous: readonly ReadEntry[], current: readonly ReadEntry[]): ReadEntry[] {
  if (current.length === 0) return [];
  if (previous.length === 0) return [...current];
  const maxOverlap = Math.min(previous.length, current.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    let matches = true;
    const offset = previous.length - overlap;
    for (let i = 0; i < overlap; i += 1) {
      const left = previous[offset + i];
      const right = current[i];
      if (!left || !right || !entriesEqual(left, right)) {
        matches = false;
        break;
      }
    }
    if (matches) return current.slice(overlap);
  }
  return [...current];
}

export interface BotChatProgressOptions {
  maxBytes?: number;
  maxEntries?: number;
  baseline?: readonly ReadEntry[];
}

/** Tracks one turn's chat entries and renders only entries not sent yet. */
export class BotChatProgressTracker {
  private previous: ReadEntry[] | undefined;
  private emittedEntries = 0;
  private emittedBytes = 0;
  private exhausted = false;
  private readonly maxBytes: number;
  private readonly maxEntries: number;

  constructor(options: BotChatProgressOptions = {}) {
    this.maxBytes = options.maxBytes ?? PROGRESS_MAX_BYTES;
    this.maxEntries = options.maxEntries ?? PROGRESS_MAX_ENTRIES;
    if (options.baseline !== undefined) this.previous = [...options.baseline];
  }

  get isExhausted(): boolean {
    return this.exhausted;
  }

  /** Rendered blocks for entries that appeared since the previous observation.
   * The first call without a baseline establishes the baseline instead. */
  diff(entries: readonly ReadEntry[]): string[] {
    if (this.exhausted) return [];
    if (this.previous === undefined) {
      this.previous = [...entries];
      return [];
    }
    if (entries.length === 0) return [];
    const fresh = newEntriesSince(this.previous, entries);
    this.previous = [...entries];
    const accepted: string[] = [];
    for (const entry of fresh) {
      if (this.emittedEntries >= this.maxEntries) {
        this.exhausted = true;
        break;
      }
      const rendered = renderAgentEntry(entry);
      if (rendered.length === 0) continue;
      const bytes = Buffer.byteLength(rendered, 'utf8') + 1;
      if (this.emittedBytes + bytes > this.maxBytes) {
        this.exhausted = true;
        break;
      }
      accepted.push(rendered);
      this.emittedEntries += 1;
      this.emittedBytes += bytes;
    }
    return accepted;
  }
}

export interface BotChatProgressPollerOptions {
  pollMs: number;
  tracker: BotChatProgressTracker;
  read: () => Promise<readonly ReadEntry[]>;
  emit: (content: string) => void | Promise<void>;
  logger: Logger;
}

/** Poll `agent read` until stopped or the tracker is exhausted. Reads are
 * serialized: the next timer is armed only after the previous read settles. */
export function startBotChatProgressPolling(options: BotChatProgressPollerOptions): { stop(): void } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const stop = (): void => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const schedule = (): void => {
    if (stopped || options.pollMs <= 0 || options.tracker.isExhausted) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, options.pollMs);
    timer.unref();
  };
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const entries = await options.read();
      if (stopped) return;
      const lines = options.tracker.diff(entries);
      if (lines.length > 0) {
        try {
          await options.emit(formatProgressEventContent(lines.join('\n')));
        } catch (error) {
          options.logger.warn('bot-chat progress emit failed; stopping progress polling', {
            message: error instanceof Error ? error.message : String(error),
          });
          stop();
          return;
        }
      }
    } catch (error) {
      options.logger.warn('bot-chat progress read failed; continuing the turn', {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (!stopped) {
        if (options.tracker.isExhausted) {
          options.logger.info('bot-chat progress budget exhausted; stopping progress polling');
          stop();
        } else {
          schedule();
        }
      }
    }
  };
  schedule();
  return { stop };
}
