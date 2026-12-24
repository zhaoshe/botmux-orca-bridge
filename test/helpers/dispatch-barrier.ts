import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export interface DispatchRecord {
  pid: number;
  phase: 'start' | 'end';
  role?: string;
  rc?: number;
}

export interface TimelineEvent {
  type: string;
  turnId?: string;
}

export function parseDispatchLog(text: string): DispatchRecord[] {
  return text.trim().split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as DispatchRecord]; } catch { return []; }
  });
}

export function readDispatchLog(path: string): DispatchRecord[] {
  try { return parseDispatchLog(readFileSync(path, 'utf8')); } catch { return []; }
}

/**
 * Wait until every agent-read dispatch recorded at process start (including a
 * child starved before Node/lock acquisition) has logged its end. End is
 * written by the recorder after the fake process exits and persists world.json.
 * A dispatch that never ends keeps the barrier waiting until the deadline.
 */
export async function waitForAgentReadSettled(
  logPath: string,
  readCount: () => number,
  timeoutMs = 8000,
): Promise<{ count: number; starts: number }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const records = readDispatchLog(logPath).filter((r) => r.role === 'agent-read');
    const started = new Set<number>();
    const ended = new Set<number>();
    for (const record of records) {
      if (record.phase === 'start') started.add(record.pid);
      else ended.add(record.pid);
    }
    const pending = [...started].filter((pid) => !ended.has(pid));
    if (started.size > 0 && pending.length === 0) {
      return { count: readCount(), starts: started.size };
    }
    if (Date.now() >= deadline) {
      throw new Error(`dispatched agent reads did not settle (pending=${pending.length})`);
    }
    await sleep(15);
  }
}

export function agentReadStartCount(logPath: string): number {
  return readDispatchLog(logPath).filter((r) => r.role === 'agent-read' && r.phase === 'start').length;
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
}

/**
 * Positive post-final barrier: drain reads already dispatched, then observe an
 * explicit window spanning several 50 ms poll intervals. Fails if a new read is
 * dispatched/counted or any progress/tool/CoT output lands after the final.
 */
export async function assertPollingStopped(options: PollingStopOptions): Promise<void> {
  const observeMs = options.observeMs ?? 350;
  const drained = await waitForAgentReadSettled(options.logPath, options.readCount, options.drainTimeoutMs ?? 8000);
  const startsAtDrain = agentReadStartCount(options.logPath);
  const eventsAtDrain = options.events.length;
  await sleep(observeMs);
  const startsAfter = agentReadStartCount(options.logPath);
  const countAfter = options.readCount();
  const lateOutput = postFinalOutput(options.events, options.finalIndex);
  const failures: string[] = [];
  if (startsAfter > startsAtDrain) failures.push(`new agent-read dispatch after final (${startsAtDrain} -> ${startsAfter})`);
  if (countAfter > drained.count) failures.push(`agent-read call count grew after drain (${drained.count} -> ${countAfter})`);
  if (options.events.length > eventsAtDrain && lateOutput.length > 0) {
    failures.push(`progress/tool/CoT output after final: ${lateOutput.map((e) => e.type).join(',')}`);
  } else if (lateOutput.length > 0) {
    failures.push(`progress/tool/CoT output after final: ${lateOutput.map((e) => e.type).join(',')}`);
  }
  if (failures.length) throw new Error(`post-final polling/output not stopped: ${failures.join('; ')}`);
}
