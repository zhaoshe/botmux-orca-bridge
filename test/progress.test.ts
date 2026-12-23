import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Logger } from '../src/log.js';
import type { ReadEntry } from '../src/orca/adapter.js';
import {
  BotChatProgressTracker,
  BotChatToolTracker,
  formatProgressEventContent,
  isBotChatProgressEntry,
  newEntriesSince,
  startBotChatProgressPolling,
} from '../src/progress.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeLogger(warnings: string[], infos: string[] = []): Logger {
  return {
    warn: (message: string) => warnings.push(message),
    info: (message: string) => infos.push(message),
    debug: () => {},
    error: () => {},
    log: () => {},
  } as unknown as Logger;
}

test('newEntriesSince handles appends, sliding windows and duplicates', () => {
  const a: ReadEntry = { kind: 'tool', name: 'a', state: 'running' };
  const b: ReadEntry = { kind: 'tool', name: 'b', state: 'running' };
  const c: ReadEntry = { kind: 'tool', name: 'c', state: 'completed' };
  const d: ReadEntry = { kind: 'message', role: 'assistant', text: 'done' };
  assert.deepEqual(newEntriesSince([], [a, b]), [a, b]);
  assert.deepEqual(newEntriesSince([a, b], [a, b, c]), [c]);
  assert.deepEqual(newEntriesSince([a, b, c], [a, b, c]), []);
  assert.deepEqual(newEntriesSince([a, b, c], [b, c, d]), [d]);
  assert.deepEqual(newEntriesSince([a, b, c], [c, d]), [d]);
  assert.deepEqual(newEntriesSince([a, b, c], [d]), [d]);
  assert.deepEqual(newEntriesSince([a, b], [a, b, a, b]), [a, b]);
  assert.deepEqual(newEntriesSince([a, b], [b, c]), [c]);
});

test('newEntriesSince aligns a full 100-entry window that slides', () => {
  const entries: ReadEntry[] = Array.from({ length: 100 }, (_, i) => ({ kind: 'tool', name: `t${i}`, state: 'completed' }));
  const fresh: ReadEntry[] = Array.from({ length: 3 }, (_, i) => ({ kind: 'tool', name: `n${i}`, state: 'completed' }));
  const next = [...entries.slice(3), ...fresh];
  assert.deepEqual(newEntriesSince(entries, next).map((entry) => entry.name), ['n0', 'n1', 'n2']);
});

test('tool tracker preserves identity across a sliding window and does not replay the baseline', () => {
  const baseline: ReadEntry = { kind: 'tool', name: 'read', state: 'running' };
  const anchor: ReadEntry = { kind: 'message', role: 'user', text: 'new request' };
  const search: ReadEntry = { kind: 'tool', name: 'search', state: 'running' };
  const tracker = new BotChatToolTracker([baseline]);
  const first = tracker.diff([{ ...baseline, state: 'completed' }, anchor, search]);
  assert.deepEqual(first, {
    activities: ['search'],
    cot: [{ kind: 'tool_call', id: 'tool-1', name: 'search' }],
  });
  const shifted = [anchor, { ...search, state: 'completed' }, { kind: 'tool', name: 'edit_file', state: 'running' }];
  assert.deepEqual(tracker.diff(shifted), {
    activities: ['edit_file'],
    cot: [
      { kind: 'tool_call', id: 'tool-1', name: 'search' },
      { kind: 'tool_result', id: 'tool-1' },
      { kind: 'tool_call', id: 'tool-2', name: 'edit_file' },
    ],
  });
  assert.deepEqual(tracker.diff(shifted), { activities: [] });
});

test('tool snapshots reserve result slots and only include identifier-shaped names', () => {
  const tracker = new BotChatToolTracker([]);
  const calls: ReadEntry[] = Array.from({ length: 65 }, (_, i) => ({
    kind: 'tool',
    name: i === 0 ? 'shell --token PRIVATE' : i === 1 ? 'token:PRIVATE' : `${i}${'x'.repeat(118)}`,
    state: 'running',
  }));
  const first = tracker.diff(calls);
  assert.equal(first.activities.length, 65);
  assert.equal(first.cot?.length, 64);
  assert.deepEqual(first.cot?.[0], { kind: 'tool_call', id: 'tool-1', name: 'tool' });
  assert.deepEqual(first.cot?.[1], { kind: 'tool_call', id: 'tool-2', name: 'tool' });
  const completed = tracker.diff(calls.map((call) => ({ ...call, state: 'completed' })));
  assert.deepEqual(completed.activities, []);
  assert.equal(completed.cot?.length, 128);
  assert.deepEqual(completed.cot?.slice(0, 64), first.cot);
  assert.ok(Buffer.byteLength(JSON.stringify(completed.cot)) < 64 * 1024);
});

test('progress tracker emits only new entries and renders them like the transcript', () => {
  const start: ReadEntry = { kind: 'message', role: 'user', text: 'start' };
  const tracker = new BotChatProgressTracker({ baseline: [start] });
  assert.deepEqual(tracker.diff([start]), []);
  const lines = tracker.diff([
    start,
    { kind: 'tool', name: 'search', state: 'completed' },
    { kind: 'tool', name: 'shell' },
    { kind: 'message', role: 'assistant', text: 'all green' },
    { kind: 'error', text: 'boom' },
  ]);
  assert.deepEqual(lines, [
    '[tool search: completed]',
    '[tool shell]',
    'assistant: all green',
    '[error] boom',
  ]);
  assert.deepEqual(tracker.diff([
    start,
    { kind: 'tool', name: 'search', state: 'completed' },
    { kind: 'tool', name: 'shell' },
    { kind: 'message', role: 'assistant', text: 'all green' },
    { kind: 'error', text: 'boom' },
  ]), []);
});

test('structured bot-chat progress ignores prompts, tool states and the final sentinel', () => {
  assert.equal(isBotChatProgressEntry({ kind: 'message', role: 'user', text: '<user_message>hello</user_message>' }), false);
  assert.equal(isBotChatProgressEntry({ kind: 'tool', name: 'shell', state: 'completed' }), false);
  assert.equal(isBotChatProgressEntry({ kind: 'error', text: 'boom' }), false);
  assert.equal(isBotChatProgressEntry({ kind: 'message', role: 'assistant', text: 'BOTMUX_NOTHING_TO_SEND' }), false);
  assert.equal(isBotChatProgressEntry({ kind: 'message', role: 'assistant', text: 'working on step 2' }), true);
});

test('progress event content ends at a line boundary without rewriting the body', () => {
  assert.equal(formatProgressEventContent('1到20的和：210'), '1到20的和：210\n');
  assert.equal(formatProgressEventContent('line one\nline two\n'), 'line one\nline two\n');
  assert.equal(formatProgressEventContent('line one\n\n'), 'line one\n\n');
  assert.equal(formatProgressEventContent('trailing space '), 'trailing space \n');
});

test('progress tracker sets the baseline on its first read when none was captured', () => {
  const tracker = new BotChatProgressTracker();
  assert.deepEqual(tracker.diff([{ kind: 'tool', name: 'search', state: 'running' }]), []);
  assert.deepEqual(tracker.diff([
    { kind: 'tool', name: 'search', state: 'running' },
    { kind: 'tool', name: 'search', state: 'completed' },
  ]), ['[tool search: completed]']);
});

test('progress tracker stops at the entry and byte budgets', () => {
  const entry: ReadEntry = { kind: 'tool', name: 'search', state: 'completed' };
  const entries: ReadEntry[] = [entry, { ...entry, name: 'shell' }, { ...entry, name: 'read' }];
  const byCount = new BotChatProgressTracker({ baseline: [], maxEntries: 2 });
  assert.deepEqual(byCount.diff(entries), ['[tool search: completed]', '[tool shell: completed]']);
  assert.equal(byCount.isExhausted, true);
  assert.deepEqual(byCount.diff([...entries, { ...entry, name: 'later' }]), []);

  const byBytes = new BotChatProgressTracker({ baseline: [], maxBytes: 40 });
  assert.deepEqual(byBytes.diff(entries), ['[tool search: completed]']);
  assert.equal(byBytes.isExhausted, true);
  assert.deepEqual(byBytes.diff(entries), []);
});

test('progress poller streams growing entries and stops cleanly', async () => {
  const warnings: string[] = [];
  const snapshots: ReadEntry[][] = [
    [{ kind: 'tool', name: 'search', state: 'running' }],
    [{ kind: 'tool', name: 'search', state: 'running' }, { kind: 'tool', name: 'search', state: 'completed' }],
    [
      { kind: 'tool', name: 'search', state: 'running' },
      { kind: 'tool', name: 'search', state: 'completed' },
      { kind: 'message', role: 'assistant', text: 'done' },
    ],
  ];
  let reads = 0;
  const emitted: string[] = [];
  const baseline = snapshots[0] ?? [];
  const poller = startBotChatProgressPolling({
    pollMs: 10,
    tracker: new BotChatProgressTracker({ baseline }),
    read: async () => {
      const snapshot = snapshots[Math.min(reads, snapshots.length - 1)];
      reads += 1;
      return snapshot ?? [];
    },
    emit: (content) => {
      emitted.push(content);
    },
    logger: fakeLogger(warnings),
  });
  await sleep(80);
  poller.stop();
  const readsAtStop = reads;
  await sleep(40);
  assert.equal(reads, readsAtStop, 'no reads after stop');
  assert.deepEqual(emitted, ['[tool search: completed]\n', 'assistant: done\n']);
  assert.deepEqual(warnings, []);
});

test('progress poller logs read failures and keeps polling', async () => {
  const warnings: string[] = [];
  let reads = 0;
  const emitted: string[] = [];
  const poller = startBotChatProgressPolling({
    pollMs: 10,
    tracker: new BotChatProgressTracker({ baseline: [] }),
    read: async () => {
      reads += 1;
      if (reads === 1) throw new Error('simulated read failure');
      return [{ kind: 'tool', name: 'search', state: 'completed' }];
    },
    emit: (content) => {
      emitted.push(content);
    },
    logger: fakeLogger(warnings),
  });
  await sleep(80);
  poller.stop();
  assert.ok(reads >= 2, 'kept polling after a failure');
  assert.ok(warnings.some((line) => line.includes('progress read failed')));
  assert.deepEqual(emitted, ['[tool search: completed]\n']);
});
