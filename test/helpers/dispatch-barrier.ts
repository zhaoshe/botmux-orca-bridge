import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export interface DispatchRecord {
  pid?: number;
  phase: 'spawn' | 'start' | 'end' | 'final-boundary';
  role?: string;
  rc?: number;
  at?: number;
}

export interface TimelineEvent {
  type: string;
  turnId?: string;
}

interface Origin {
  pid: number;
  index: number;
  role: string;
}

interface Analysis {
  records: DispatchRecord[];
  boundaryIndex: number | null;
  origins: Map<number, Origin>;
  ended: Set<number>;
}

export function parseDispatchLog(text: string): DispatchRecord[] {
  return text.trim().split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as DispatchRecord]; } catch { return []; }
  });
}

export function readDispatchLog(path: string): DispatchRecord[] {
  try { return parseDispatchLog(readFileSync(path, 'utf8')); } catch { return []; }
}

function isPollingRole(role: string | undefined): boolean {
  return role === 'agent-read' || role === 'progress-read';
}

function isScreenRole(role: string | undefined): boolean {
  return role === 'terminal-screen';
}

function analyze(records: DispatchRecord[]): Analysis {
  let boundaryIndex: number | null = null;
  const origins = new Map<number, Origin>();
  const ended = new Set<number>();
  records.forEach((record, index) => {
    if (record.phase === 'final-boundary') {
      boundaryIndex = index;
      return;
    }
    if (typeof record.pid !== 'number') return;
    if (record.phase === 'end') {
      ended.add(record.pid);
      return;
    }
    if (record.phase !== 'spawn' && record.phase !== 'start') return;
    if (!isPollingRole(record.role) && !isScreenRole(record.role)) return;
    const existing = origins.get(record.pid);
    if (!existing || index < existing.index) {
      origins.set(record.pid, { pid: record.pid, index, role: record.role ?? 'agent-read' });
    }
  });
  return { records, boundaryIndex, origins, ended };
}

/**
 * Wait until every agent-read dispatch already observed at the parent spawn
 * boundary has ended. A parent `spawn` record exists before the wrapper's
 * first shell line, so a starved child cannot create a false quiescent window.
 */
export async function waitForAgentReadSettled(
  logPath: string,
  readCount: () => number,
  timeoutMs = 8000,
): Promise<{ count: number; starts: number }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const analysis = analyze(readDispatchLog(logPath));
    const pending = [...analysis.origins.values()].filter((origin) => !analysis.ended.has(origin.pid));
    if (analysis.origins.size > 0 && pending.length === 0) {
      return { count: readCount(), starts: analysis.origins.size };
    }
    if (Date.now() >= deadline) {
      throw new Error(`dispatched agent reads did not settle (pending=${pending.length})`);
    }
    await sleep(15);
  }
}

export function agentReadStartCount(logPath: string): number {
  return analyze(readDispatchLog(logPath)).origins.size;
}

/** Progress/tool/CoT event types that must never follow the formal final. */
export function isPostFinalOutput(type: string): boolean {
  return type === 'progress' || type === 'turn_activity' || type === 'turn_cot';
}

export function postFinalOutput(events: readonly TimelineEvent[], finalIndex: number): TimelineEvent[] {
  return events.slice(finalIndex + 1).filter((event) => isPostFinalOutput(event.type));
}

export interface PollingStopOptions {
  logPath: string;
  readCount: () => number;
  events: readonly TimelineEvent[];
  finalIndex: number;
  observeMs?: number;
  drainTimeoutMs?: number;
  /** Allow the single intentional post-final terminal-screen transcript read. */
  allowTerminalScreen?: boolean;
}

function fenceIndex(analysis: Analysis, implicitFenceLineCount: number | undefined): number {
  if (analysis.boundaryIndex !== null) return analysis.boundaryIndex;
  return (implicitFenceLineCount ?? analysis.records.length) - 1;
}

/**
 * Positive post-final barrier. The final-boundary marker is written when the
 * test observes the final event. Every polling read whose parent spawn record
 * follows that fence fails immediately, even if it starts and ends during
 * drain. Pre-final reads are drained, then an observation window catches new
 * polling work and late public output.
 */
export async function assertPollingStopped(options: PollingStopOptions): Promise<void> {
  const observeMs = options.observeMs ?? 350;
  const drainTimeoutMs = options.drainTimeoutMs ?? 8000;
  const deadline = Date.now() + drainTimeoutMs;
  let implicitFenceLineCount: number | undefined;

  for (;;) {
    const analysis = analyze(readDispatchLog(options.logPath));
    if (analysis.boundaryIndex === null && implicitFenceLineCount === undefined) {
      implicitFenceLineCount = analysis.records.length;
    }
    const fence = fenceIndex(analysis, implicitFenceLineCount);
    const postPolling: Origin[] = [];
    const postScreens: Origin[] = [];
    for (const origin of analysis.origins.values()) {
      if (origin.index <= fence) continue;
      if (isScreenRole(origin.role)) postScreens.push(origin);
      else postPolling.push(origin);
    }
    if (postPolling.length > 0) {
      throw new Error(`new agent-read dispatch after final boundary (pids=${postPolling.map((o) => o.pid).join(',')})`);
    }
    if (postScreens.length > (options.allowTerminalScreen === false ? 0 : 1)) {
      throw new Error(`unexpected terminal-screen read after final boundary (pids=${postScreens.map((o) => o.pid).join(',')})`);
    }

    const pending = [...analysis.origins.values()].filter((origin) => !analysis.ended.has(origin.pid));
    if (analysis.origins.size > 0 && pending.length === 0) break;
    if (Date.now() >= deadline) {
      throw new Error(`dispatched reads did not settle before post-final barrier (pending=${pending.length})`);
    }
    await sleep(15);
  }

  const recordsAtDrain = readDispatchLog(options.logPath);
  const recordCountAtDrain = recordsAtDrain.length;
  const countAtDrain = options.readCount();
  const eventsAtDrain = options.events.length;
  await sleep(observeMs);

  const recordsAfter = readDispatchLog(options.logPath);
  const newRecords = recordsAfter.slice(recordCountAtDrain);
  const newPolling = newRecords.filter((record) =>
    (record.phase === 'spawn' || record.phase === 'start') && isPollingRole(record.role));
  const analysisAfter = analyze(recordsAfter);
  const fenceAfter = fenceIndex(analysisAfter, implicitFenceLineCount);
  const postScreensAfter = [...analysisAfter.origins.values()].filter((origin) =>
    origin.index > fenceAfter && isScreenRole(origin.role));
  const allowedScreens = options.allowTerminalScreen === false ? 0 : 1;
  const countAfter = options.readCount();
  const lateOutput = postFinalOutput(options.events, options.finalIndex);
  const failures: string[] = [];
  if (newPolling.length > 0) {
    failures.push(`new agent-read dispatch after drain (${newPolling.length})`);
  }
  if (postScreensAfter.length > allowedScreens) {
    failures.push(`unexpected terminal-screen read after final boundary (pids=${postScreensAfter.map((o) => o.pid).join(',')})`);
  }
  if (countAfter > countAtDrain) failures.push(`agent-read call count grew after drain (${countAtDrain} -> ${countAfter})`);
  if (options.events.length > eventsAtDrain && lateOutput.length > 0) {
    failures.push(`progress/tool/CoT output after final: ${lateOutput.map((e) => e.type).join(',')}`);
  } else if (lateOutput.length > 0) {
    failures.push(`progress/tool/CoT output after final: ${lateOutput.map((e) => e.type).join(',')}`);
  }
  if (failures.length) throw new Error(`post-final polling/output not stopped: ${failures.join('; ')}`);
}
