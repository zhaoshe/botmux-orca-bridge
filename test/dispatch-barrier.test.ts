import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertPollingStopped, postFinalOutput } from './helpers/dispatch-barrier.js';

function logPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'barrier-')), 'dispatches.jsonl');
}
function rec(pid: number, phase: 'start' | 'end', role = 'agent-read'): string {
  return JSON.stringify({ pid, phase, role });
}
function seedSettledRead(path: string, pid = 1): void {
  writeFileSync(path, `${rec(pid, 'start')}\n${rec(pid, 'end')}\n`);
}

test('post-final output detector flags progress/tool/CoT after the final', () => {
  const events = [
    { type: 'progress' }, { type: 'final' }, { type: 'progress' }, { type: 'turn_cot' },
  ];
  const late = postFinalOutput(events, 1);
  assert.deepEqual(late.map((e) => e.type), ['progress', 'turn_cot']);
  assert.deepEqual(postFinalOutput(events, 3), []);
});

test('barrier passes when reads settled and no output follows final', async () => {
  const path = logPath();
  seedSettledRead(path);
  const events = [{ type: 'progress' }, { type: 'final' }];
  await assertPollingStopped({
    logPath: path, readCount: () => 1, events, finalIndex: 1, observeMs: 60, drainTimeoutMs: 1000,
  });
});

test('barrier FAILS on a deliberate late progress event after final', async () => {
  const path = logPath();
  seedSettledRead(path);
  const events = [{ type: 'final' }, { type: 'progress' }];
  await assert.rejects(
    assertPollingStopped({
      logPath: path, readCount: () => 1, events, finalIndex: 0, observeMs: 40, drainTimeoutMs: 1000,
    }),
    /progress\/tool\/CoT output after final/,
  );
});

test('barrier FAILS when a new agent-read dispatch appears during observation', async () => {
  const path = logPath();
  seedSettledRead(path, 1);
  // A dispatched read appears after the drain baseline (pre-lock/start window).
  const timer = setTimeout(() => appendFileSync(path, rec(2, 'start') + '\n'), 40);
  try {
    await assert.rejects(
      assertPollingStopped({
        logPath: path, readCount: () => 1, events: [{ type: 'final' }], finalIndex: 0,
        observeMs: 160, drainTimeoutMs: 1000,
      }),
      /new agent-read dispatch/,
    );
  } finally {
    clearTimeout(timer);
  }
});

test('barrier FAILS for a continuing poller that keeps dispatching reads', async () => {
  const path = logPath();
  seedSettledRead(path, 1);
  let pid = 2;
  const timer = setInterval(() => {
    appendFileSync(path, rec(pid, 'start') + '\n' + rec(pid, 'end') + '\n');
    pid += 1;
  }, 20);
  try {
    await assert.rejects(
      assertPollingStopped({
        logPath: path, readCount: () => 1, events: [{ type: 'final' }], finalIndex: 0,
        observeMs: 220, drainTimeoutMs: 1000,
      }),
      /new agent-read dispatch|call count grew/,
    );
  } finally {
    clearInterval(timer);
  }
});
