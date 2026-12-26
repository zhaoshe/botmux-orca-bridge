import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OrcaCli } from '../src/orca/cli.js';
import { Logger } from '../src/log.js';
import { assertPollingStopped, postFinalOutput, readDispatchLog } from './helpers/dispatch-barrier.js';

const dispatchRecorder = fileURLToPath(new URL('../../test/fixtures/fake-orca/dispatch-recorder.sh', import.meta.url));
const fakeOrca = fileURLToPath(new URL('../../test/fixtures/fake-orca/orca.mjs', import.meta.url));

function logPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'barrier-')), 'dispatches.jsonl');
}
function rec(pid: number, phase: 'spawn' | 'start' | 'end', role = 'agent-read'): string {
  return JSON.stringify({ pid, phase, role });
}
function seedSettledRead(path: string, pid = 1): void {
  writeFileSync(path, `${rec(pid, 'start')}\n${rec(pid, 'end')}\n${JSON.stringify({ phase: 'final-boundary' })}\n`);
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

test('dispatch recorder keeps the parent trace role on wrapper start and end records', async () => {
  const path = logPath();
  const world = join(dirname(path), 'world.json');
  writeFileSync(world, JSON.stringify({ calls: [], runs: [], botChats: [], orchestrationMessages: [], items: [] }));
  const cli = new OrcaCli({
    bin: dispatchRecorder,
    timeoutMs: 5000,
    logger: new Logger('error'),
    env: {
      ...process.env,
      ORCA_BRIDGE_DISPATCH_LOG: path,
      FAKE_ORCA_DISPATCH_LOG: path,
      FAKE_ORCA_REAL_BIN: fakeOrca,
      FAKE_ORCA_WORLD: world,
    },
  });
  await cli.run(['agent', 'read', 'chat-1'], { traceRole: 'terminal-screen' });
  await cli.run(['agent', 'read', 'chat-2'], { traceRole: 'progress-read' });
  const records = readDispatchLog(path);
  const rolesByPid = new Map<number, string[]>();
  for (const record of records) {
    if (typeof record.pid !== 'number' || (record.phase !== 'spawn' && record.phase !== 'start' && record.phase !== 'end')) continue;
    const roles = rolesByPid.get(record.pid) ?? [];
    roles.push(record.role ?? 'missing');
    rolesByPid.set(record.pid, roles);
  }
  assert.equal(rolesByPid.size, 2);
  for (const roles of rolesByPid.values()) {
    assert.equal(roles.length, 3);
    assert.equal(new Set(roles).size, 1, `trace role drifted across spawn/start/end: ${roles.join(',')}`);
  }
  assert.deepEqual(new Set([...rolesByPid.values()].map((roles) => roles[0])), new Set(['terminal-screen', 'progress-read']));
});

test('dispatch trace env from run options reaches the parent and the wrapper', async () => {
  const path = logPath();
  const world = join(dirname(path), 'world.json');
  writeFileSync(world, JSON.stringify({ calls: [], runs: [], botChats: [], orchestrationMessages: [], items: [] }));
  const cli = new OrcaCli({ bin: dispatchRecorder, timeoutMs: 5000, logger: new Logger('error') });
  await cli.run(['agent', 'read', 'chat-1'], {
    traceRole: 'terminal-screen',
    env: {
      ...process.env,
      ORCA_BRIDGE_DISPATCH_LOG: path,
      FAKE_ORCA_DISPATCH_LOG: path,
      FAKE_ORCA_REAL_BIN: fakeOrca,
      FAKE_ORCA_WORLD: world,
    },
  });
  const records = readDispatchLog(path)
    .filter((record) => record.phase === 'spawn' || record.phase === 'start' || record.phase === 'end');
  assert.equal(records.length, 3);
  assert.deepEqual(new Set(records.map((record) => record.role)), new Set(['terminal-screen']));
});

test('an inherited dispatch trace role is cleared when no trace role is supplied', async () => {
  const path = logPath();
  const world = join(dirname(path), 'world.json');
  writeFileSync(world, JSON.stringify({ calls: [], runs: [], botChats: [], orchestrationMessages: [], items: [] }));
  const cli = new OrcaCli({
    bin: dispatchRecorder,
    timeoutMs: 5000,
    logger: new Logger('error'),
    env: {
      ...process.env,
      ORCA_BRIDGE_DISPATCH_LOG: path,
      ORCA_BRIDGE_DISPATCH_ROLE: 'terminal-screen',
      FAKE_ORCA_DISPATCH_LOG: path,
      FAKE_ORCA_REAL_BIN: fakeOrca,
      FAKE_ORCA_WORLD: world,
    },
  });
  await cli.run(['agent', 'read', 'chat-1']);
  const records = readDispatchLog(path)
    .filter((record) => record.phase === 'spawn' || record.phase === 'start' || record.phase === 'end');
  assert.equal(records.length, 3);
  assert.deepEqual(new Set(records.map((record) => record.role)), new Set(['agent-read']));
});

test('an inherited dispatch trace role is cleared even when no dispatch log is configured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'barrier-role-'));
  const echo = join(dir, 'echo-orca.sh');
  writeFileSync(echo, '#!/bin/sh\nprintf \'{"ok":true,"result":{"role":"%s"}}\\n\' "${ORCA_BRIDGE_DISPATCH_ROLE:-null}"\n');
  chmodSync(echo, 0o755);
  const cli = new OrcaCli({
    bin: echo,
    timeoutMs: 5000,
    logger: new Logger('error'),
    env: { ...process.env, ORCA_BRIDGE_DISPATCH_ROLE: 'terminal-screen' },
  });
  const result = await cli.run(['agent', 'read', 'chat-1']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.result, { role: 'null' });
});

test('barrier classifies wrapper-first post-final records by their forwarded trace role', async () => {
  const allowed = logPath();
  writeFileSync(allowed, [
    JSON.stringify({ phase: 'final-boundary' }),
    rec(2, 'start', 'terminal-screen'),
    rec(2, 'spawn', 'terminal-screen'),
    rec(2, 'end', 'terminal-screen'),
  ].join('\n') + '\n');
  await assertPollingStopped({
    logPath: allowed,
    readCount: () => 1,
    events: [{ type: 'final' }],
    finalIndex: 0,
    observeMs: 20,
    drainTimeoutMs: 1000,
  });

  const rejected = logPath();
  writeFileSync(rejected, [
    JSON.stringify({ phase: 'final-boundary' }),
    rec(2, 'start', 'progress-read'),
    rec(2, 'spawn', 'progress-read'),
    rec(2, 'end', 'progress-read'),
  ].join('\n') + '\n');
  await assert.rejects(
    assertPollingStopped({
      logPath: rejected,
      readCount: () => 1,
      events: [{ type: 'final' }],
      finalIndex: 0,
      observeMs: 20,
      drainTimeoutMs: 1000,
    }),
    /new agent-read dispatch after final boundary/,
  );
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

test('barrier waits for a parent-spawned child whose wrapper start is delayed', async () => {
  const path = logPath();
  writeFileSync(path, `${rec(1, 'start')}\n${rec(1, 'end')}\n`);
  const command = [
    'sleep 0.12',
    `printf '{"pid":%s,"phase":"start","role":"agent-read"}\\n' "$$" >> ${JSON.stringify(path)}`,
    `printf '{"pid":%s,"phase":"end","role":"agent-read"}\\n' "$$" >> ${JSON.stringify(path)}`,
  ].join('; ');
  const child = spawn('/bin/sh', ['-c', command], {
    stdio: 'ignore',
  });
  assert.ok(child.pid);
  appendFileSync(path, `${rec(child.pid, 'spawn')}\n`);
  appendFileSync(path, `${JSON.stringify({ phase: 'final-boundary' })}\n`);
  const started = Date.now();
  await assertPollingStopped({
    logPath: path,
    readCount: () => 1,
    events: [{ type: 'final' }],
    finalIndex: 0,
    observeMs: 40,
    drainTimeoutMs: 2000,
  });
  assert.ok(Date.now() - started >= 100, 'barrier must wait for the in-flight parent dispatch');
  if (child.exitCode === null) await new Promise((resolve) => child.on('exit', resolve));
});

test('barrier FAILS for a read that starts and completes during drain', async () => {
  const path = logPath();
  writeFileSync(path, `${rec(1, 'start')}\n${JSON.stringify({ phase: 'final-boundary' })}\n`);
  let reads = 1;
  const lateTimer = setTimeout(() => {
    reads = 2;
    appendFileSync(path, rec(2, 'start') + '\n' + rec(2, 'end') + '\n');
  }, 20);
  const endTimer = setTimeout(() => appendFileSync(path, rec(1, 'end') + '\n'), 70);
  try {
    await assert.rejects(
      assertPollingStopped({
        logPath: path,
        readCount: () => reads,
        events: [{ type: 'final' }],
        finalIndex: 0,
        observeMs: 40,
        drainTimeoutMs: 1000,
      }),
      /new agent-read dispatch after final boundary/,
    );
  } finally {
    clearTimeout(lateTimer);
    clearTimeout(endTimer);
  }
});

test('barrier allows one labeled terminal-screen read but rejects a second', async () => {
  const path = logPath();
  writeFileSync(path, `${JSON.stringify({ phase: 'final-boundary' })}\n${rec(1, 'start', 'terminal-screen')}\n${rec(1, 'end', 'terminal-screen')}\n`);
  await assertPollingStopped({
    logPath: path,
    readCount: () => 1,
    events: [{ type: 'final' }],
    finalIndex: 0,
    observeMs: 20,
    drainTimeoutMs: 1000,
  });

  const second = logPath();
  writeFileSync(second, `${JSON.stringify({ phase: 'final-boundary' })}\n${rec(1, 'start', 'terminal-screen')}\n${rec(1, 'end', 'terminal-screen')}\n${rec(2, 'start', 'terminal-screen')}\n${rec(2, 'end', 'terminal-screen')}\n`);
  await assert.rejects(
    assertPollingStopped({
      logPath: second,
      readCount: () => 2,
      events: [{ type: 'final' }],
      finalIndex: 0,
      observeMs: 20,
      drainTimeoutMs: 1000,
    }),
    /terminal-screen read after final boundary/,
  );
});

test('barrier allows one post-final terminal-screen after a pre-boundary screen', async () => {
  const path = logPath();
  writeFileSync(path, [
    rec(1, 'spawn', 'terminal-screen'), rec(1, 'start', 'terminal-screen'), rec(1, 'end', 'terminal-screen'),
    JSON.stringify({ phase: 'final-boundary' }),
    rec(2, 'spawn', 'terminal-screen'), rec(2, 'start', 'terminal-screen'), rec(2, 'end', 'terminal-screen'),
  ].join('\n') + '\n');
  await assertPollingStopped({
    logPath: path,
    readCount: () => 2,
    events: [{ type: 'final' }],
    finalIndex: 0,
    observeMs: 20,
    drainTimeoutMs: 1000,
  });
});

test('barrier rejects a second post-final terminal-screen dispatched during observation', async () => {
  const path = logPath();
  const gate = join(dirname(path), 'release-terminal-screen');
  writeFileSync(path, `${JSON.stringify({ phase: 'final-boundary' })}\n${rec(1, 'spawn', 'terminal-screen')}\n${rec(1, 'start', 'terminal-screen')}\n${rec(1, 'end', 'terminal-screen')}\n`);
  const cli = new OrcaCli({
    bin: dispatchRecorder,
    timeoutMs: 5000,
    logger: new Logger('error'),
    env: {
      ...process.env,
      ORCA_BRIDGE_DISPATCH_LOG: path,
      FAKE_ORCA_DISPATCH_LOG: path,
      FAKE_ORCA_REAL_BIN: fakeOrca,
      FAKE_ORCA_GATE_FILE: gate,
    },
  });
  let launched = false;
  let second: Promise<unknown> | undefined;
  const readCount = () => {
    if (!launched) {
      launched = true;
      // Dispatch the real child at the observation baseline; the recorder is
      // gated so it remains in flight when the barrier returns.
      second = cli.run(['agent', 'read', 'chat-1', '--json'], { traceRole: 'terminal-screen' });
    }
    return 1;
  };
  try {
    await assert.rejects(
      assertPollingStopped({
        logPath: path,
        readCount,
        events: [{ type: 'final' }],
        finalIndex: 0,
        observeMs: 140,
        drainTimeoutMs: 2000,
      }),
      /terminal-screen read after final boundary/,
    );
    assert.ok(second, 'second screen dispatch must have been launched');
  } finally {
    writeFileSync(gate, 'release');
    if (second) await second.catch(() => undefined);
  }
});
