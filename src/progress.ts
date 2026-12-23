import type { Logger } from './log.js';
import type { ReadEntry, ReadTool } from './orca/adapter.js';
import { TURN_ACTIVITY_KINDS, type TurnActivityKind, type TurnCotEntry } from './protocol/types.js';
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
  return current.slice(entryOverlap(previous, current, entriesEqual));
}

function entryOverlap(
  previous: readonly ReadEntry[],
  current: readonly ReadEntry[],
  equal: (left: ReadEntry, right: ReadEntry) => boolean,
): number {
  const maxOverlap = Math.min(previous.length, current.length);
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    let matches = true;
    const offset = previous.length - overlap;
    for (let i = 0; i < overlap; i += 1) {
      const left = previous[offset + i];
      const right = current[i];
      if (!left || !right || !equal(left, right)) {
        matches = false;
        break;
      }
    }
    if (matches) return overlap;
  }
  return 0;
}

const activityKinds = new Set<string>(TURN_ACTIVITY_KINDS);
const terminalToolStates = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'aborted']);
const publicToolName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
// Reserve a result slot for each call. With these short ASCII names and
// generated IDs, the whole 128-entry wire event stays well below 64 KiB.
const MAX_COT_CALLS = 64;

function activityKind(name: string): TurnActivityKind {
  const normalized = name.toLowerCase();
  if (normalized === 'shell' || normalized === 'exec_command') return 'command';
  if (normalized === 'write_stdin') return 'wait_command';
  return activityKinds.has(normalized) ? normalized as TurnActivityKind : 'tool';
}

function toolIsDone(entry: ReadEntry): boolean {
  return terminalToolStates.has(entry.state ?? '');
}

function sameToolObservation(previous: ReadEntry, current: ReadEntry): boolean {
  if (previous.kind === 'tool' && current.kind === 'tool') {
    return previous.name === current.name && (!toolIsDone(previous) || toolIsDone(current));
  }
  if (previous.kind === 'message' && current.kind === 'message' && previous.pending
      && previous.role === current.role && current.text?.startsWith(previous.text ?? '')) return true;
  return entriesEqual(previous, current);
}

interface ToolObservation {
  id: string;
  done: boolean;
}

interface BotChatToolUpdate {
  activities: TurnActivityKind[];
  cot?: readonly TurnCotEntry[];
}

/** Orca does not expose call IDs. Carry each call's identity across
 * overlapping transcript windows and in-place state changes. */
export class BotChatToolTracker {
  private previous: readonly ReadEntry[] | undefined;
  private observations: Array<ToolObservation | undefined> = [];
  private readonly cot: TurnCotEntry[] = [];
  private callCount = 0;

  constructor(baseline?: readonly ReadEntry[]) {
    this.previous = baseline;
  }

  diff(entries: readonly ReadEntry[]): BotChatToolUpdate {
    const activities: TurnActivityKind[] = [];
    if (entries.length === 0) return { activities };
    const previous = this.previous;
    this.previous = entries;
    const overlap = previous ? entryOverlap(previous, entries, sameToolObservation) : 0;
    const oldObservations = this.observations;
    this.observations = new Array(entries.length);
    // Without any shared entry we cannot distinguish a replaced snapshot
    // from old calls being shown again. Rebaseline instead of replaying it.
    if (!previous || (previous.length > 0 && overlap === 0)) return { activities };

    const priorSize = this.cot.length;
    for (const [index, entry] of entries.entries()) {
      if (entry.kind !== 'tool') continue;
      let observation = index < overlap ? oldObservations[previous.length - overlap + index] : undefined;
      if (index >= overlap) {
        // Do not relay a name containing arbitrary text, e.g. a command
        // line or a credential assignment instead of a tool identifier.
        const name = entry.name && entry.name.trim() === entry.name && publicToolName.test(entry.name) ? entry.name : 'tool';
        activities.push(activityKind(name));
        this.callCount += 1;
        if (this.callCount <= MAX_COT_CALLS) {
          const id = `tool-${this.callCount}`;
          observation = { id, done: false };
          this.cot.push({ kind: 'tool_call', id, name });
        }
      }
      if (observation && !observation.done && toolIsDone(entry)) {
        observation.done = true;
        this.cot.push({ kind: 'tool_result', id: observation.id });
      }
      this.observations[index] = observation;
    }
    return { activities, ...(this.cot.length > priorSize ? { cot: [...this.cot] } : {}) };
  }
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
  filterProgress?: (entries: readonly ReadEntry[]) => readonly ReadEntry[];
  tools?: BotChatToolTracker;
  emit: (content: string, tools?: BotChatToolUpdate) => void | Promise<void>;
  logger: Logger;
}

/** Poll `agent read` until stopped or no tracker needs more reads. Reads are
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
    if (stopped || options.pollMs <= 0 || (!options.tools && options.tracker.isExhausted)) return;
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
      const wasExhausted = options.tracker.isExhausted;
      const lines = options.tracker.diff(options.filterProgress?.(entries) ?? entries);
      if (!wasExhausted && options.tracker.isExhausted) {
        options.logger.info('bot-chat progress budget exhausted');
      }
      const tools = options.tools?.diff(entries);
      if (lines.length > 0 || tools?.activities.length || tools?.cot) {
        try {
          await options.emit(lines.length ? formatProgressEventContent(lines.join('\n')) : '', tools);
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
      schedule();
    }
  };
  schedule();
  return { stop };
}
