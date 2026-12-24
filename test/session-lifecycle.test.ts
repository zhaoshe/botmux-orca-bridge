import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Event } from '../src/protocol/types.js';

const providerBin = fileURLToPath(new URL('../../bin/botmux-orca-provider', import.meta.url));
const fakeOrca = fileURLToPath(new URL('../../test/fixtures/fake-orca/orca.mjs', import.meta.url));

interface HarnessOptions {
  surface?: 'chat' | 'terminal';
  target?: 'agent' | 'bot-chat';
  bot?: string;
  env?: NodeJS.ProcessEnv;
  parentFromRepo?: boolean;
  /** Reuse an existing harness directory to test a provider restart. */
  dir?: string;
  coordinator?: boolean | 'title';
  coordinatorChat?: 'open' | 'closed' | 'missing';
}

const coordinatorId = '11111111-1111-4111-8111-111111111111';
const otherCoordinatorId = '22222222-2222-4222-8222-222222222222';

class Harness {
  readonly child: ChildProcess;
  readonly events: Event[] = [];
  readonly dir: string;
  readonly worldPath: string;
  readonly repoDir: string;
  stderr = '';
  private readonly waiters: Array<{ predicate: (event: Event) => boolean; resolve: (event: Event) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = [];

  constructor(options: HarnessOptions = {}) {
    this.dir = options.dir ?? mkdtempSync(join(tmpdir(), 'bridge-lifecycle-'));
    this.worldPath = join(this.dir, 'world.json');
    this.repoDir = join(this.dir, 'repo');
    mkdirSync(this.repoDir, { recursive: true });
    execFileSync('git', ['init', '-q', this.repoDir]);
    if (options.coordinator && !readdirSync(this.dir).includes('world.json')) {
      const row = { id: coordinatorId, bot: 'test-bot', title: "your owner's agent: BotMuxBridge",
        home: false, closed: options.coordinatorChat === 'closed',
        entries: [{ kind: 'message', role: 'assistant', text: 'PRIVATE_OTHER_TOPIC_HISTORY' }] };
      writeFileSync(this.worldPath, JSON.stringify({ calls: [], runs: [], worktrees: [], agents: [], terminals: [],
        botChats: options.coordinatorChat === 'missing' ? [] : [row] }));
    }
    this.child = spawn(process.execPath, [providerBin], {
      env: {
        ...process.env,
        ORCA_BIN: fakeOrca,
        ORCA_BRIDGE_STATE_DIR: join(this.dir, 'state'),
        ...(options.target === 'bot-chat' ? { ORCA_BRIDGE_TARGET: 'bot-chat', ORCA_BRIDGE_BOT: options.bot ?? 'test-bot' } : {}),
        ORCA_BRIDGE_SURFACE: options.surface ?? 'chat',
        ORCA_BRIDGE_WAIT_TIMEOUT_S: '2',
        ORCA_BRIDGE_MAX_TURN_WAIT_S: '6',
        ORCA_BRIDGE_POLL_MS: '50',
        ORCA_BRIDGE_DRAIN_TIMEOUT_S: '2',
        ORCA_BRIDGE_LOG_LEVEL: 'debug',
        FAKE_ORCA_WORLD: this.worldPath,
        ...(options.coordinator ? {
          ORCA_BRIDGE_BOT_CHAT_MODE: 'coordinator',
          ORCA_BRIDGE_COORDINATOR_CHAT: options.coordinator === 'title' ? '' : coordinatorId,
          ORCA_BRIDGE_COORDINATOR_CHAT_TITLE: options.coordinator === 'title' ? 'BotMuxBridge' : '',
          ORCA_BRIDGE_COORDINATOR_ROOT: realpathSync(this.repoDir),
        } : {}),
        ...(options.parentFromRepo ? { ORCA_BRIDGE_WORKTREE_MODE: 'child', ORCA_BRIDGE_PARENT_WORKTREE: `path:${realpathSync(this.repoDir)}` } : {}),
        ...(options.env ?? {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    const stdout = this.child.stdout!;
    const stderr = this.child.stderr!;
    stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Event);
        index = buffer.indexOf('\n');
      }
    });
    stderr.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    this.child.on('exit', (code, signal) => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`provider exited (code ${code}, signal ${signal}) before the expected event; stderr: ${this.stderr}`));
      }
    });
  }

  private receive(event: Event): void {
    this.events.push(event);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(event);
      }
    }
  }

  send(command: Record<string, unknown>): void {
    this.child.stdin!.write(`${JSON.stringify({ protocol: 'botmux.remote-runner', version: 1, ...command })}\n`);
  }

  next(predicate: (event: Event) => boolean, timeoutMs = 8000): Promise<Event> {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error(`timed out waiting for event; got: ${JSON.stringify(this.events)}\nstderr: ${this.stderr}`));
      }, timeoutMs);
      const waiter = { predicate, resolve, reject, timer };
      this.waiters.push(waiter);
    });
  }

  world(): {
    worktrees: Array<{ id: string; path: string; isMainWorktree?: boolean; parentWorktreeId?: string }>;
    agents: Array<{ entries: unknown[] }>;
    terminals: Array<{ status: string; tail: string[] }>;
    calls: Array<{ args: string[] }>;
    runs: Array<{ id: string; objective: string }>;
    botChats: Array<{ id: string; bot: string; title: string; closed?: boolean; lastSaid?: string | null; lastAsked?: string }>;
    orchestrationMessages: Array<{
      id: string;
      type: string;
      from: string;
      to: string;
      subject: string;
      body: string;
      handled: boolean;
      payload?: Record<string, unknown>;
      run_id?: string;
      thread_id?: string | null;
    }>;
    pendingBotReplies: Array<unknown>;
    items: Array<{ uid: string; events: Array<{ id: string }> }>;
  } {
    try {
      return JSON.parse(readFileSync(this.worldPath, 'utf8'));
    } catch {
      return { worktrees: [], agents: [], terminals: [], calls: [], runs: [], botChats: [], orchestrationMessages: [], pendingBotReplies: [], items: [] };
    }
  }

  async close(): Promise<void> {
    this.child.stdin!.end();
    await new Promise((resolve) => this.child.on('exit', resolve));
  }
}

const hello = (requestId: string) => ({ type: 'hello', requestId, sessionId: 's1', requiredCapabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'] });
const start = (requestId: string, cwd: string) => ({ type: 'start', requestId, sessionId: 's1', cwd });
const turn = (requestId: string, turnId: string, content: string) => ({ type: 'turn', requestId, turnId, content });

const itemUid = '33333333-3333-4333-8333-333333333333';
const unrelatedItemUid = '66666666-6666-4666-8666-666666666666';

test('two source topics follow the same real Item and an unrelated source follows a different Item', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '1800',
    FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['ONE_PUBLIC_CHECK']),
    FAKE_ORCA_ITEM_STATUS: 'needs_you', FAKE_ORCA_ITEM_LATE: '1',
    FAKE_ORCA_ITEM_EVENTS_ON_READ: '1', FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '1800',
    FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['TWO_PUBLIC_CONTINUATION']),
    FAKE_ORCA_ITEM_REPLAY: '1', FAKE_ORCA_ITEM_LATE: '1',
    FAKE_ORCA_ITEM_EVENTS_ON_READ: '1', FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  const h3 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir, env: {
    FAKE_ORCA_COORDINATOR_ITEM: unrelatedItemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '1500',
    FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['UNRELATED_CHECK']),
    FAKE_ORCA_ITEM_EVENTS_ON_READ: '1', FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  try {
    for (const [h, id] of [[h1, 's1'], [h2, 's2'], [h3, 's3']] as const) {
      h.send({ ...start(id, h.repoDir), sessionId: id });
      await h.next((e) => e.type === 'ready');
    }
    h1.send({ ...turn('one', 'one-turn', 'first deliverable'), dispatchAttempt: 0 });
    await h1.next((e) => e.type === 'progress' && e.content.includes('事项 1'));
    h2.send({ ...turn('two', 'two-turn', 'continue that deliverable'), dispatchAttempt: 0 });
    await h1.next((e) => e.type === 'final');
    await h2.next((e) => e.type === 'final');
    h3.send(turn('other', 'other-turn', 'an unrelated deliverable'));
    await h3.next((e) => e.type === 'final');
    const texts = [h1, h2, h3].map((h) => h.events.filter((e) => e.type === 'progress').map((e) => e.content).join(''));
    assert.match(texts[0]!, /事项 1.*\n处理中/);
    assert.match(texts[0]!, /ONE_PUBLIC_CHECK/);
    assert.match(texts[0]!, /待你确认/);
    assert.doesNotMatch(texts[0]!, /TWO_PUBLIC_CONTINUATION|UNRELATED_CHECK|PRIVATE_|LATE_ITEM/);
    assert.match(texts[1]!, /事项 1.*\n待你确认/);
    assert.match(texts[1]!, /TWO_PUBLIC_CONTINUATION/);
    assert.doesNotMatch(texts[1]!, /ONE_PUBLIC_CHECK|UNRELATED_CHECK|PRIVATE_|LATE_ITEM/);
    assert.match(texts[2]!, /事项 2/);
    assert.match(texts[2]!, /UNRELATED_CHECK/);
    assert.doesNotMatch(texts[2]!, /ONE_PUBLIC_CHECK|TWO_PUBLIC_CONTINUATION|PRIVATE_|LATE_ITEM/);
    assert.equal(h1.world().items.length, 2);
    const calls = h1.world().calls.filter((c) => c.args.slice(0, 3).join(' ') === 'bot item show');
    assert.ok(calls.some((c) => c.args.includes('--after')));
    assert.equal(h1.world().calls.some((c) => c.args[2] === 'add' || c.args[2] === 'comment' || c.args[0] === 'agent'), false);
    for (const h of [h1, h2, h3]) {
      assert.equal(h.events.filter((e) => e.type === 'final').length, 1);
      assert.equal(h.events.some((e) => e.type === 'turn_activity' || e.type === 'failure'), false);
      const display = h.events.filter((e) => e.type === 'turn_cot');
      assert.ok(display.length > 0);
      assert.ok(display.every((e) => e.entries.every((entry) => entry.kind === 'thinking')));
      const last = display.at(-1)!;
      assert.equal(last.entries.length, h.events.filter((e) => e.type === 'progress').length);
      const finalIndex = h.events.findIndex((e) => e.type === 'final');
      assert.ok(h.events.slice(finalIndex + 1).every((e) => e.type !== 'turn_cot' && e.type !== 'progress'));
      const text = h.events.filter((e) => e.type === 'progress').map((e) => e.content).join('');
      assert.equal((text.match(/事项 \d+ · /g) ?? []).length, 1);
      assert.doesNotMatch(text, /Following recorded|Recorded Item|In progress|Needs you|\be\d+:/);
    }
  } finally { await Promise.all([h1.close(), h2.close(), h3.close()]); }
});

for (const [name, env, expectedReads] of [
  ['wrong source Bot', { FAKE_ORCA_ITEM_BIND_OVERRIDE: JSON.stringify({ botName: 'other' }) }, false],
  ['wrong Item owner', { FAKE_ORCA_ITEM_BIND_OVERRIDE: JSON.stringify({ botId: unrelatedItemUid }) }, true],
  ['permission refused', { FAKE_ORCA_ITEM_DENY: '1' }, true],
  ['missing baseline cursor', { FAKE_ORCA_ITEM_BAD_CURSOR: '1' }, true],
  ['sliding baseline lost', { FAKE_ORCA_ITEM_SLIDING: '1', FAKE_ORCA_ITEM_BAD_CURSOR: '1' }, true],
] as const) {
  test(`invalid Item progress ${name} never exposes content or prevents a native final`, async () => {
    const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
      FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_ITEM_TITLE: 'PRIVATE_ITEM_TITLE',
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '2200', ...env,
    } });
    try {
      h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
      h.send(turn('t', 'item-turn', 'work'));
      await h.next((e) => e.type === 'final');
      const text = h.events.filter((e) => e.type === 'progress').map((e) => e.content).join('');
      assert.doesNotMatch(text, /PRIVATE_ITEM_TITLE|PRIVATE_OLD_ANALYSIS/);
      assert.equal(h.world().calls.some((c) => c.args.slice(0, 3).join(' ') === 'bot item show'), expectedReads);
      assert.equal(h.events.filter((e) => e.type === 'final').length, 1);
    } finally { await h.close(); }
  });
}

test('a bound Item with no new events produces only its real initial state, not invented milestones', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '900',
    FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  try {
    h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'quiet-turn', 'work'));
    await h.next((e) => e.type === 'final');
    const progress = h.events.filter((e) => e.type === 'progress');
    assert.equal(progress.length, 1);
    assert.equal(progress[0]!.content, '事项 1 · Public deliverable\n处理中\n');
    assert.doesNotMatch(progress[0]!.content, /e[0-9]+:|PRIVATE_OLD_ANALYSIS|[0-9]+%/);
  } finally { await h.close(); }
});

test('Item display keeps its heading once and identical text from different recorded events stays distinct', async () => {
  const text = '已核对 onTurn、StateStore.load 和 ORCA_BRIDGE_BOT';
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '3000',
    FAKE_ORCA_ITEM_TITLE: '恢复边界', FAKE_ORCA_ITEM_STATUS: 'needs_you',
    FAKE_ORCA_ITEM_REPLAY: '1', FAKE_ORCA_ITEM_MILESTONES: JSON.stringify([text, text]),
    FAKE_ORCA_ITEM_EVENTS_ON_READ: '1', FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  try {
    h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'format-item', 'work'));
    await h.next((e) => e.type === 'final');
    const progress = h.events.filter((e) => e.type === 'progress').map((e) => e.content);
    assert.deepEqual(progress, ['事项 1 · 恢复边界\n处理中\n', `${text}\n`, '待你确认\n', `${text}\n`]);
    const display = h.events.filter((e) => e.type === 'turn_cot').at(-1)!;
    assert.deepEqual(display.entries.map((e) => e.kind === 'thinking' ? e.text : ''), progress.map((s) => s.trim()));
    assert.equal(new Set(display.entries.map((e) => e.id)).size, 4);
    assert.doesNotMatch(progress.join(''), /Following|Recorded|Needs you|In progress|\be\d+:/);
  } finally { await h.close(); }
});

test('bound Item watermark and event dedupe survive timeout and provider resume', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '5000',
    ORCA_BRIDGE_MAX_TURN_WAIT_S: '2', FAKE_ORCA_ITEM_REPLAY: '1',
    FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['BEFORE_ITEM_TIMEOUT', 'AFTER_ITEM_TIMEOUT', 'AFTER_ITEM_REATTACH']),
    FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  let saved: Extract<Event, { type: 'ready' }>['state'];
  try {
    h1.send(start('s1', h1.repoDir));
    const ready = await h1.next((e) => e.type === 'ready');
    assert.equal(ready.type, 'ready'); saved = ready.state;
    h1.send({ ...turn('t', 'item-recovery', 'work'), dispatchAttempt: 3 });
    await h1.next((e) => e.type === 'progress' && e.content.includes('BEFORE_ITEM_TIMEOUT'));
    await h1.next((e) => e.type === 'failure' && e.code === 'turn_timeout');
  } finally { await h1.close(); }
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir, env: { FAKE_ORCA_ITEM_REPLAY: '1' } });
  try {
    h2.send({ type: 'resume', requestId: 'r', sessionId: 's1', cwd: h2.repoDir, state: saved });
    await h2.next((e) => e.type === 'final');
    const text = h2.events.filter((e) => e.type === 'progress').map((e) => e.content).join('');
    assert.match(text, /AFTER_ITEM_TIMEOUT/);
    assert.match(text, /AFTER_ITEM_REATTACH/);
    assert.doesNotMatch(text, /BEFORE_ITEM_TIMEOUT|PRIVATE_|Following recorded|事项 1/);
    const display = h2.events.filter((e) => e.type === 'turn_cot');
    assert.ok(display.length > 0 && display.every((e) => e.dispatchAttempt === 3));
    assert.ok(display.at(-1)!.entries.some((entry) => entry.kind === 'thinking' && entry.text.includes('BEFORE_ITEM_TIMEOUT')),
      'resume restores the cumulative display prefix but does not replay terminal chunks');
    assert.equal(h2.world().orchestrationMessages.filter((m) => m.type === 'question').length, 1);
  } finally { await h2.close(); }
});

test('detach stops the Item watcher and session-only cancel never changes the shared Item or chat', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '4200',
    ORCA_BRIDGE_DRAIN_TIMEOUT_S: '1', FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['DETACHED_ITEM_UPDATE']),
  } });
  try {
    h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'item-detach', 'work'));
    await h.next((e) => e.type === 'progress');
    h.send({ type: 'cancel', requestId: 'busy-cancel' });
    await h.next((e) => e.type === 'failure' && e.requestId === 'busy-cancel' && e.code === 'cancel_unsupported');
    h.send({ type: 'detach', requestId: 'detach' });
    await h.next((e) => e.type === 'status' && e.requestId === 'detach');
    const reads = () => h.world().calls.filter((c) => c.args.slice(0, 3).join(' ') === 'bot item show').length;
    const before = reads(), events = h.events.length;
    h.send({ type: 'status', requestId: 'settled' });
    await h.next((e) => e.type === 'status' && e.requestId === 'settled');
    assert.equal(reads(), before);
    assert.equal(h.events.slice(events).some((e) => e.type === 'progress' || e.type === 'final'), false);
    h.send({ type: 'cancel', requestId: 'idle-cancel' });
    await h.next((e) => e.type === 'status' && e.requestId === 'idle-cancel' && e.status === 'closed');
    assert.equal(h.world().botChats[0]?.closed, false);
    assert.equal(h.world().calls.some((c) => ['comment', 'set', 'done', 'cancel'].includes(c.args[2] ?? '')), false);
  } finally { await h.close(); }
});
test('delivery mode uses an existing coordinator, sends rules each turn and shows only source records', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: { FAKE_ORCA_BOT_REPLY_TEXT: 'OWNER_RESULT' } });
  try {
    h.send(start('s', realpathSync(h.repoDir)));
    const ready = await h.next((e) => e.type === 'ready');
    assert.equal(ready.type === 'ready' && ready.state.remoteSessionId, '11111111-1111-4111-8111-111111111111');
    await h.next((e) => e.type === 'terminal_screen');
    for (const turnId of ['turn-first', 'turn-followup']) {
      h.send(turn(`r-${turnId}`, turnId, `<user_message>source request ${turnId}</user_message>`));
      await h.next((e) => e.type === 'final' && e.turnId === turnId);
    }
    await h.next((e) => e.type === 'terminal_screen' && e.snapshot.includes('turn-followup'));
    const world = h.world();
    assert.equal(world.botChats.length, 1);
    assert.equal(world.runs.length, 1);
    const questions = world.orchestrationMessages.filter((m) => m.type === 'question');
    assert.equal(questions.length, 2, 'no opening mail in delivery mode');
    for (const question of questions) {
      assert.match(question.body, /Bot 协调规则/);
      assert.match(question.body, /能读 Item\/Session 不代表/);
      assert.ok(question.body.indexOf('Bot 协调规则') < question.body.indexOf('<user_message>'));
      assert.match(question.body, /不自动关闭任何 Item/);
    }
    assert.equal(world.calls.some((c) => c.args[0] === 'agent' || c.args[0] === 'worktree'
      || c.args.includes('new') || c.args.includes('open')), false);
    assert.equal(h.events.some((e) => e.type === 'progress'), false);
    for (const screen of h.events.filter((e) => e.type === 'terminal_screen')) {
      if (screen.type !== 'terminal_screen') continue;
      assert.doesNotMatch(screen.snapshot, /Bot 协调规则|PRIVATE_OTHER_TOPIC_HISTORY|Orca chat 记录/);
    }
    const persisted = JSON.parse(readFileSync(join(h.dir, 'state',
      readdirSync(join(h.dir, 'state')).find((f) => f.endsWith('.json'))!), 'utf8'));
    assert.match(persisted.coordinator.rulesHash, /^[a-f0-9]{64}$/);
    assert.equal(persisted.coordinatorRequests.length, 2);
  } finally { await h.close(); }
});

test('Item reattach re-waits the original question and resumes watching its saved cursor', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '4200',
    ORCA_BRIDGE_DRAIN_TIMEOUT_S: '1', FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['AFTER_LOCAL_REATTACH']),
    FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS: '1',
  } });
  try {
    h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'reattach-item', 'work'));
    await h.next((e) => e.type === 'progress');
    h.send({ type: 'detach', requestId: 'detach' });
    await h.next((e) => e.type === 'status' && e.requestId === 'detach');
    h.send({ type: 'reattach', requestId: 'reattach' });
    await h.next((e) => e.type === 'status' && e.requestId === 'reattach');
    h.send(turn('retry', 'reattach-item', 'work'));
    await h.next((e) => e.type === 'final');
    const progress = h.events.filter((e) => e.type === 'progress').map((e) => e.content);
    assert.equal(progress.filter((s) => s.includes('事项 1')).length, 1);
    assert.equal(progress.filter((s) => s.includes('AFTER_LOCAL_REATTACH')).length, 1);
    assert.equal(h.world().orchestrationMessages.filter((m) => m.type === 'question').length, 1);
  } finally { await h.close(); }
});

test('Item permissions are rechecked after binding and later native final still wins', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_TURN_REPLY_DELAY_MS: '1100',
    FAKE_ORCA_ITEM_DENY_AFTER: '1', FAKE_ORCA_ITEM_MILESTONES: JSON.stringify(['NO_LONGER_AUTHORIZED']),
    FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ_COUNT: '2',
  } });
  try {
    h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'denied-item', 'work'));
    await h.next((e) => e.type === 'final');
    const text = h.events.filter((e) => e.type === 'progress').map((e) => e.content).join('');
    assert.match(text, /事项 1/);
    assert.match(text, /暂时无法读取事项进展/);
    assert.doesNotMatch(text, /NO_LONGER_AUTHORIZED/);
  } finally { await h.close(); }
});

test('Item updates already behind a native final are fenced even on lost-send replay', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_COORDINATOR_ITEM: itemUid, FAKE_ORCA_ITEM_LATE: '1',
    FAKE_ORCA_LOST_REPLY: 'orchestration-send-existing', FAKE_ORCA_LOST_REPLY_ONCE: '1',
  } });
  try {
    h.send(start('s1', h.repoDir)); await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'late-item', 'work'));
    await h.next((e) => e.type === 'failure' && e.code === 'send_failed');
    h.send(turn('retry', 'late-item', 'work'));
    await h.next((e) => e.type === 'final');
    assert.equal(h.events.filter((e) => e.type === 'final').length, 1);
    assert.equal(h.events.some((e) => e.type === 'progress'), false);
    assert.equal(h.world().orchestrationMessages.filter((m) => m.type === 'question').length, 1);
    assert.equal(h.world().calls.some((c) => c.args.slice(0, 3).join(' ') === 'bot item show'), false);
  } finally { await h.close(); }
});

test('delivery mode rejects Home, closed and unverified chat state without reopening or Run creation', async () => {
  for (const flags of [{ home: true }, { closed: true }, { closed: undefined }]) {
    const h = new Harness({ target: 'bot-chat', coordinator: true });
    try {
      const world = h.world();
      writeFileSync(h.worldPath, JSON.stringify({ ...world, botChats: world.botChats.map((c) => ({ ...c, ...flags })) }));
      h.send(start('s', realpathSync(h.repoDir)));
      await h.next((e) => e.type === 'failure' && e.requestId === 's');
      assert.equal(h.world().calls.some((c) => c.args.includes('open') || c.args.includes('send') || c.args.includes('run-create')), false);
    } finally { await h.close(); }
  }
});

test('delivery resume rejects changed rules, mode and root, but reattaches unchanged without new resources', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true });
  h1.send(start('s', realpathSync(h1.repoDir)));
  const ready = await h1.next((e) => e.type === 'ready');
  if (ready.type !== 'ready') throw new Error('no ready');
  await h1.close();
  const statePath = join(h1.dir, 'state', readdirSync(join(h1.dir, 'state')).find((f) => f.endsWith('.json'))!);
  const initial = readFileSync(statePath, 'utf8');
  const stale = JSON.parse(initial);
  stale.coordinator.rulesHash = '0'.repeat(64);
  writeFileSync(statePath, JSON.stringify(stale));
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir });
  try {
    h2.send({ type: 'resume', requestId: 'stale', sessionId: 's1', cwd: h2.repoDir, state: ready.state });
    const failed = await h2.next((e) => e.type === 'failure' && e.requestId === 'stale');
    assert.equal(failed.type === 'failure' && failed.code, 'state_mismatch');
    h2.send(turn('after-rejection', 'rejected-turn', 'must not send'));
    const turnFailure = await h2.next((e) => e.type === 'failure' && e.turnId === 'rejected-turn');
    assert.equal(turnFailure.type === 'failure' && turnFailure.code, 'not_ready');
  } finally { await h2.close(); }
  writeFileSync(statePath, initial);
  const h3 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir });
  try {
    h3.send({ type: 'resume', requestId: 'wrong-root', sessionId: 's1', cwd: '/tmp', state: ready.state });
    await h3.next((e) => e.type === 'failure' && e.requestId === 'wrong-root');
    h3.send({ type: 'resume', requestId: 'rebuild', resumeMode: 'rebuild', sessionId: 's1', cwd: h3.repoDir, state: ready.state });
    await h3.next((e) => e.type === 'failure' && e.requestId === 'rebuild');
    h3.send({ type: 'resume', requestId: 'ok', sessionId: 's1', cwd: h3.repoDir, state: ready.state });
    await h3.next((e) => e.type === 'ready' && e.requestId === 'ok');
    assert.equal(h3.world().runs.length, 1);
    assert.equal(h3.world().botChats.length, 1);
  } finally { await h3.close(); }
  const h4 = new Harness({ target: 'bot-chat', dir: h1.dir });
  try {
    h4.send({ type: 'resume', requestId: 'default', sessionId: 's1', cwd: h4.repoDir, state: ready.state });
    await h4.next((e) => e.type === 'failure' && e.requestId === 'default');
  } finally { await h4.close(); }
});

test('delivery resume refuses persisted chat substitution without sending to the substituted chat', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true });
  h1.send(start('s', realpathSync(h1.repoDir)));
  const ready = await h1.next((e) => e.type === 'ready');
  if (ready.type !== 'ready') throw new Error('no ready');
  await h1.close();
  const statePath = join(h1.dir, 'state', readdirSync(join(h1.dir, 'state')).find((f) => f.endsWith('.json'))!);
  const stale = JSON.parse(readFileSync(statePath, 'utf8'));
  stale.chatId = '22222222-2222-4222-8222-222222222222';
  writeFileSync(statePath, JSON.stringify(stale));
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir });
  try {
    h2.send({ type: 'resume', requestId: 'substitute', sessionId: 's1', cwd: h2.repoDir,
      state: { ...ready.state, remoteSessionId: stale.chatId, agentThreadId: stale.chatId } });
    const failed = await h2.next((e) => e.type === 'failure' && e.requestId === 'substitute');
    assert.equal(failed.type === 'failure' && failed.code, 'state_mismatch');
    h2.send(turn('blocked', 'blocked-turn', 'must not send'));
    await h2.next((e) => e.type === 'failure' && e.turnId === 'blocked-turn');
    assert.equal(h2.world().calls.some((c) => c.args.includes('send') || c.args.includes('open')), false);
  } finally { await h2.close(); }
});

test('two delivery providers keep interleaved source replies separate while sharing only the coordinator entry', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_BOT_REPLY_TEXT: 'DELIVERY_ONE_ONLY', FAKE_ORCA_TURN_REPLY_DELAY_MS: '1200',
    FAKE_ORCA_COORDINATOR_PROGRESS: JSON.stringify(['ONE_PROGRESS', 'ONE_PROGRESS']),
    FAKE_ORCA_LATE_COORDINATOR_PROGRESS: '1',
    FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_MAIL: '1',
    FAKE_ORCA_CHAT_GROWTH: JSON.stringify([
      { kind: 'message', role: 'user', text: 'DIRECT_ORCA_USER' },
      { kind: 'message', role: 'assistant', text: 'DIRECT_ORCA_RESPONSE' },
      { kind: 'tool', name: 'shell', text: 'PRIVATE_NATIVE_TOOL' },
    ]),
  } });
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir, env: {
    FAKE_ORCA_BOT_REPLY_TEXT: 'DELIVERY_TWO_ONLY', FAKE_ORCA_TURN_REPLY_DELAY_MS: '1000',
    FAKE_ORCA_COORDINATOR_PROGRESS: JSON.stringify(['TWO_PROGRESS']),
    FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_MAIL: '1',
  } });
  try {
    h1.send(start('s1', realpathSync(h1.repoDir)));
    h2.send({ type: 'start', requestId: 's2', sessionId: 's2', cwd: realpathSync(h2.repoDir) });
    await Promise.all([h1.next((e) => e.type === 'ready'), h2.next((e) => e.type === 'ready')]);
    h1.send(turn('t1', 'turn-one', '<user_message>DELIVERY_ONE_REQUEST</user_message>'));
    await waitForQuestion(h1, 'botmux: turn turn-one');
    h2.send(turn('t2', 'turn-two', '<user_message>DELIVERY_TWO_REQUEST</user_message>'));
    const [one, two] = await Promise.all([h1.next((e) => e.type === 'final'), h2.next((e) => e.type === 'final')]);
    assert.equal(one.type === 'final' && one.content, 'DELIVERY_ONE_ONLY');
    assert.equal(two.type === 'final' && two.content, 'DELIVERY_TWO_ONLY');
    const [s1, s2] = await Promise.all([
      h1.next((e) => e.type === 'terminal_screen' && e.snapshot.includes('DELIVERY_ONE_ONLY')),
      h2.next((e) => e.type === 'terminal_screen' && e.snapshot.includes('DELIVERY_TWO_ONLY')),
    ]);
    assert.ok(s1.type === 'terminal_screen' && !s1.snapshot.includes('DELIVERY_TWO'));
    assert.ok(s2.type === 'terminal_screen' && !s2.snapshot.includes('DELIVERY_ONE'));
    assert.equal(h1.world().runs.length, 2);
    assert.equal(h1.world().botChats.length, 1);
    const mail = h1.world().orchestrationMessages;
    const questions = mail.filter((m) => m.type === 'question');
    assert.equal(questions.length, 2);
    const firstReplyIndex = mail.findIndex((m) => m.payload?.requestId === questions[0]!.id);
    assert.ok(firstReplyIndex > 0 && firstReplyIndex < mail.indexOf(questions[1]!), 'second send waited for the first formal reply');
    assert.equal(h1.world().calls.some((c) => c.args[0] === 'agent' || c.args.includes('new')), false);
    assert.deepEqual(h1.events.filter((e) => e.type === 'progress').map((e) => e.content), ['ONE_PROGRESS\n']);
    assert.deepEqual(h2.events.filter((e) => e.type === 'progress').map((e) => e.content), ['TWO_PROGRESS\n']);
    assert.equal([...h1.events, ...h2.events].some((e) => e.type === 'turn_activity' || e.type === 'turn_cot'), false);
    assert.doesNotMatch(JSON.stringify([...h1.events, ...h2.events]), /DIRECT_ORCA_|PRIVATE_NATIVE_TOOL|LATE_PROGRESS/);
    assert.ok(mail.some((m) => m.body === 'LATE_PROGRESS'));
    assert.equal(h1.events.filter((e) => e.type === 'final').length, 1);
  } finally { await Promise.all([h1.close(), h2.close()]); }
});

for (const [fixture, failOpen, creates, reopens] of [
  ['open', false, 0, 0], ['closed', false, 0, 1], ['missing', false, 1, 0], ['closed', true, 1, 1],
] as const) {
  test(`coordinator title resolves ${fixture} (reopen fails: ${failOpen}) across simultaneous starts`, async () => {
    const h1 = new Harness({ target: 'bot-chat', coordinator: 'title', coordinatorChat: fixture,
      env: { ...(failOpen ? { FAKE_ORCA_BOT_CHAT_OPEN_FAIL: '1' } : {}), FAKE_ORCA_BOT_REPLY_DELAY_MS: '300' } });
    const h2 = new Harness({ target: 'bot-chat', coordinator: 'title', dir: h1.dir,
      env: { ...(failOpen ? { FAKE_ORCA_BOT_CHAT_OPEN_FAIL: '1' } : {}), FAKE_ORCA_BOT_REPLY_DELAY_MS: '300' } });
    try {
      h1.send(start('s1', h1.repoDir));
      h2.send({ ...start('s2', h2.repoDir), sessionId: 's2' });
      const [one, two] = await Promise.all([h1.next((e) => e.type === 'ready'), h2.next((e) => e.type === 'ready')]);
      assert.equal(one.type, 'ready');
      assert.equal(two.type, 'ready');
      const chatId = one.state.remoteSessionId;
      assert.equal(chatId, two.state.remoteSessionId);
      assert.equal(chatId === coordinatorId, creates === 0);
      const world = h1.world();
      assert.equal(world.calls.filter((c) => c.args.includes('new')).length, creates);
      assert.equal(world.botChats.find((c) => c.id === chatId)?.title, 'BotMuxBridge');
      assert.equal(world.calls.filter((c) => c.args.slice(0, 3).join(' ') === 'bot chats open').length, reopens);
      for (const file of readdirSync(join(h1.dir, 'state')).filter((f) => f.endsWith('.json'))) {
        const persisted = JSON.parse(readFileSync(join(h1.dir, 'state', file), 'utf8'));
        assert.equal(persisted.chatId, chatId);
        assert.equal(persisted.coordinatorChatId, chatId);
      }
      h1.send(turn('business', 'business-turn', 'hello coordinator'));
      await h1.next((e) => e.type === 'final' && e.turnId === 'business-turn');
      if (creates) {
        const messages = h1.world().orchestrationMessages;
        const bootstrapReply = messages.findIndex((m) => m.subject === 'Re: BotMuxBridge');
        assert.ok(bootstrapReply >= 0 && bootstrapReply < messages.findIndex((m) => m.subject === 'botmux: turn business-turn'));
      }
    } finally { await Promise.all([h1.close(), h2.close()]); }
  });
}

test('coordinator title start recovers the new chat from its inbox and persists the binding across restart', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: 'title', coordinatorChat: 'missing', env: {
    FAKE_ORCA_NEW_CHAT_TITLE: 'Renamed coordinator', FAKE_ORCA_CHAT_RENAME_FAIL: '1',
  } });
  let saved: Extract<Event, { type: 'ready' }>['state'];
  try {
    h1.send(start('s1', h1.repoDir));
    const ready = await h1.next((e) => e.type === 'ready');
    assert.equal(ready.type, 'ready');
    saved = ready.state;
    assert.equal(saved.remoteSessionId, h1.world().botChats[0]?.id);
  } finally { await h1.close(); }
  const h2 = new Harness({ target: 'bot-chat', coordinator: 'title', dir: h1.dir });
  try {
    h2.send({ type: 'resume', requestId: 'r1', cwd: h2.repoDir, sessionId: 's1', state: saved });
    const ready = await h2.next((e) => e.type === 'ready');
    assert.equal(ready.type, 'ready');
    assert.equal(ready.state.remoteSessionId, saved.remoteSessionId);
    assert.equal(h2.world().botChats[0]?.title, 'BotMuxBridge');
    assert.equal(h2.world().calls.filter((c) => c.args.includes('new')).length, 1);
  } finally { await h2.close(); }
});

for (const lost of [false, true]) {
  test(`coordinator title retries safely by binding after ${lost ? 'lost rename receipt' : 'unsupported rename'}`, async () => {
    const h1 = new Harness({ target: 'bot-chat', coordinator: 'title',
      env: lost ? { FAKE_ORCA_LOST_REPLY: 'chat-rename' } : { FAKE_ORCA_CHAT_RENAME_FAIL: '1' } });
    let saved: Extract<Event, { type: 'ready' }>['state'];
    try {
      h1.send(start('s1', h1.repoDir));
      const ready = await h1.next((e) => e.type === 'ready');
      assert.equal(ready.type, 'ready');
      saved = ready.state;
      assert.equal(saved.remoteSessionId, coordinatorId);
      assert.equal(h1.world().botChats[0]?.title, lost ? 'BotMuxBridge' : "your owner's agent: BotMuxBridge");
    } finally { await h1.close(); }
    const h2 = new Harness({ target: 'bot-chat', coordinator: 'title', dir: h1.dir });
    try {
      h2.send({ type: 'resume', requestId: 'resume', sessionId: 's1', cwd: h2.repoDir, state: saved });
      const ready = await h2.next((e) => e.type === 'ready');
      assert.equal(ready.type === 'ready' && ready.state.remoteSessionId, coordinatorId);
      const world = h2.world();
      assert.deepEqual(world.botChats.map((c) => [c.id, c.title]), [[coordinatorId, 'BotMuxBridge']]);
      assert.equal(world.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'chat rename').length, lost ? 1 : 2);
      assert.equal(world.calls.some((c) => c.args.includes('new')), false);
    } finally { await h2.close(); }
  });
}

test('52fc367 coordinator state upgrades rules on verified reattach without changing the Run, chat or generation', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: 'title' });
  let saved: Extract<Event, { type: 'ready' }>['state'];
  try {
    h1.send(start('s1', h1.repoDir));
    const ready = await h1.next((e) => e.type === 'ready');
    assert.equal(ready.type, 'ready');
    saved = ready.state;
    await h1.next((e) => e.type === 'terminal_screen');
  } finally { await h1.close(); }
  const dir = join(h1.dir, 'state');
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith('.json'))!);
  const old = JSON.parse(readFileSync(file, 'utf8'));
  old.coordinator.rulesHash = 'ce5f1da7cd2fadebe4f235bccc186e80d6ff021b057e24b7ba4282d3c2b146ad';
  writeFileSync(file, JSON.stringify(old));
  const h2 = new Harness({ target: 'bot-chat', coordinator: 'title', dir: h1.dir });
  try {
    h2.send({ type: 'resume', requestId: 'resume', sessionId: 's1', cwd: h2.repoDir, state: saved });
    const ready = await h2.next((e) => e.type === 'ready');
    assert.equal(ready.type, 'ready');
    assert.deepEqual(ready.state, saved);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).coordinator.rulesHash, saved.providerState?.rulesHash);
    assert.equal(h2.world().runs.length, 1);
    assert.equal(h2.world().botChats.length, 1);
  } finally { await h2.close(); }
});

test('coordinator timeout and reattach dedupe progress and a settled turn is not sent again', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: {
    ORCA_BRIDGE_MAX_TURN_WAIT_S: '1', FAKE_ORCA_TURN_REPLY_DELAY_MS: '3000',
    FAKE_ORCA_COORDINATOR_PROGRESS: JSON.stringify(['BEFORE_TIMEOUT', 'BEFORE_TIMEOUT', 'AFTER_TIMEOUT']),
    FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_MAIL: '1',
  } });
  let saved: Extract<Event, { type: 'ready' }>['state'];
  try {
    h1.send(start('s1', h1.repoDir));
    const ready = await h1.next((e) => e.type === 'ready');
    assert.equal(ready.type, 'ready');
    saved = ready.state;
    h1.send(turn('t', 'recovered-turn', 'recover me'));
    await h1.next((e) => e.type === 'progress' && e.content === 'BEFORE_TIMEOUT\n');
    await h1.next((e) => e.type === 'failure' && e.code === 'turn_timeout');
  } finally { await h1.close(); }
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir });
  try {
    h2.send({ type: 'resume', requestId: 'resume', sessionId: 's1', cwd: h2.repoDir, state: saved });
    const ready = await h2.next((e) => e.type === 'ready');
    assert.equal(ready.type === 'ready' && ready.recoveredTurn?.turnId, 'recovered-turn');
    await h2.next((e) => e.type === 'final');
    assert.deepEqual(h2.events.filter((e) => e.type === 'progress').map((e) => e.content), ['AFTER_TIMEOUT\n']);
    h2.send(turn('replayed', 'recovered-turn', 'recover me'));
    const refusal = await h2.next((e) => e.type === 'failure' && e.requestId === 'replayed');
    assert.equal(refusal.type === 'failure' && refusal.code, 'turn_refused');
    assert.equal(h2.world().orchestrationMessages.filter((m) => m.type === 'question').length, 1);
    assert.equal(h2.events.filter((e) => e.type === 'final').length, 1);
  } finally { await h2.close(); }
});

test('coordinator final fences progress in the same inbox snapshot and lost send replay never creates a second question', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_LOST_REPLY: 'orchestration-send-existing', FAKE_ORCA_LOST_REPLY_ONCE: '1',
    FAKE_ORCA_LATE_COORDINATOR_PROGRESS: 'same-batch',
  } });
  try {
    h.send(start('s1', h.repoDir));
    await h.next((e) => e.type === 'ready');
    h.send(turn('first', 'replay-turn', 'send once'));
    await h.next((e) => e.type === 'failure' && e.code === 'send_failed');
    h.send(turn('retry', 'replay-turn', 'send once'));
    await h.next((e) => e.type === 'final');
    const mail = h.world().orchestrationMessages;
    assert.equal(mail.filter((m) => m.type === 'question').length, 1);
    assert.ok(mail.some((m) => m.body === 'LATE_PROGRESS'));
    assert.equal(h.events.filter((e) => e.type === 'final').length, 1);
    assert.equal(h.events.some((e) => e.type === 'progress'), false);
  } finally { await h.close(); }
});

test('coordinator cancel is local when another session is active; lock waiting times out and a retry can send', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: { FAKE_ORCA_TURN_REPLY_DELAY_MS: '2500' } });
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir,
    env: { ORCA_BRIDGE_COORDINATOR_LOCK_WAIT_S: '1' } });
  const h3 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir });
  try {
    for (const [h, id] of [[h1, 's1'], [h2, 's2'], [h3, 's3']] as const) {
      h.send({ ...start(id, h.repoDir), sessionId: id });
      await h.next((e) => e.type === 'terminal_screen');
    }
    h1.send(turn('first', 'first-turn', 'hold the chat'));
    await h1.next((e) => e.type === 'status' && e.requestId === 'first');
    await waitForQuestion(h1, 'botmux: turn first-turn');
    h1.send({ type: 'cancel', requestId: 'active-cancel' });
    const activeCancel = await h1.next((e) => e.type === 'failure' && e.requestId === 'active-cancel');
    assert.equal(activeCancel.type === 'failure' && activeCancel.code, 'cancel_unsupported');
    h3.send({ type: 'cancel', requestId: 'idle-cancel' });
    const idleCancel = await h3.next((e) => e.type === 'status' && e.requestId === 'idle-cancel');
    assert.equal(idleCancel.type === 'status' && idleCancel.status, 'closed');
    h2.send(turn('blocked', 'second-turn', 'wait my turn'));
    const timeout = await h2.next((e) => e.type === 'failure' && e.turnId === 'second-turn');
    assert.equal(timeout.type === 'failure' && timeout.code, 'busy');
    assert.match(timeout.type === 'failure' ? timeout.message : '', /timed out waiting for coordinator chat/);
    assert.equal(h1.world().orchestrationMessages.filter((m) => m.type === 'question').length, 1);
    await h1.next((e) => e.type === 'final');
    h2.send(turn('retry', 'second-turn', 'wait my turn'));
    await h2.next((e) => e.type === 'final');
    assert.equal(h1.world().botChats[0]?.closed, false);
    assert.equal(h1.world().calls.some((c) => c.args.includes('close') || c.args[0] === 'agent'), false);
  } finally { await Promise.all([h1.close(), h2.close(), h3.close()]); }
});

async function waitForQuestion(h: Harness, subject: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (h.world().orchestrationMessages.some((m) => m.type === 'question' && m.subject === subject)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`no fake Orca question with subject ${subject}`);
}

test('different coordinator chat IDs run concurrently in the same state directory', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: { FAKE_ORCA_TURN_REPLY_DELAY_MS: '1800' } });
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir, env: {
    ORCA_BRIDGE_COORDINATOR_CHAT: otherCoordinatorId,
  } });
  try {
    const world = h1.world();
    world.botChats.push({ ...world.botChats[0]!, id: otherCoordinatorId, title: 'Other coordinator' });
    writeFileSync(h1.worldPath, JSON.stringify(world));
    h1.send(start('s1', h1.repoDir));
    h2.send({ ...start('s2', h2.repoDir), sessionId: 's2' });
    await Promise.all([h1.next((e) => e.type === 'ready'), h2.next((e) => e.type === 'ready')]);
    h1.send(turn('first', 'first-turn', 'slow'));
    await waitForQuestion(h1, 'botmux: turn first-turn');
    h2.send(turn('second', 'second-turn', 'fast'));
    await Promise.all([h1.next((e) => e.type === 'final'), h2.next((e) => e.type === 'final')]);
    const mail = h1.world().orchestrationMessages;
    assert.ok(mail.findIndex((m) => m.subject === 'Re: botmux: turn second-turn')
      < mail.findIndex((m) => m.subject === 'Re: botmux: turn first-turn'));
  } finally { await Promise.all([h1.close(), h2.close()]); }
});

test('coordinator turn timeout keeps the chat reserved until the old formal answer arrives', async () => {
  const h1 = new Harness({ target: 'bot-chat', coordinator: true, env: {
    ORCA_BRIDGE_MAX_TURN_WAIT_S: '1', FAKE_ORCA_TURN_REPLY_DELAY_MS: '3000',
  } });
  const h2 = new Harness({ target: 'bot-chat', coordinator: true, dir: h1.dir });
  try {
    h1.send(start('s1', h1.repoDir));
    h2.send({ ...start('s2', h2.repoDir), sessionId: 's2' });
    await Promise.all([h1.next((e) => e.type === 'ready'), h2.next((e) => e.type === 'ready')]);
    h1.send(turn('first', 'first-turn', 'slow'));
    await h1.next((e) => e.type === 'failure' && e.code === 'turn_timeout');
    h2.send(turn('second', 'second-turn', 'fast'));
    await h2.next((e) => e.type === 'final');
    const mail = h1.world().orchestrationMessages;
    const replyIndex = mail.findIndex((m) => m.subject === 'Re: botmux: turn first-turn');
    assert.ok(replyIndex >= 0 && replyIndex < mail.findIndex((m) => m.subject === 'botmux: turn second-turn'));
  } finally { await Promise.all([h1.close(), h2.close()]); }
});

test('delivery ignores ended-without-answer notice and waits for later formal worker-result reply', async () => {
  const h = new Harness({ target: 'bot-chat', coordinator: true, env: {
    FAKE_ORCA_TURN_REPLY_DELAY_MS: '400', FAKE_ORCA_BOT_REPLY_TEXT: 'LATER_FORMAL_RESULT',
    FAKE_ORCA_EARLY_ENDED_NOTICE: '1',
  } });
  try {
    h.send(start('s', realpathSync(h.repoDir)));
    await h.next((e) => e.type === 'ready');
    h.send(turn('t', 'notice-turn', 'source request'));
    const final = await h.next((e) => e.type === 'final');
    assert.equal(final.type === 'final' && final.content, 'LATER_FORMAL_RESULT');
    assert.equal(h.events.some((e) => e.type === 'failure'), false);
    assert.ok(h.world().orchestrationMessages.some((m) => m.body.includes('ended its turn without answering')));
    const screen = await h.next((e) => e.type === 'terminal_screen' && e.snapshot.includes('LATER_FORMAL_RESULT'));
    assert.ok(screen.type === 'terminal_screen' && !screen.snapshot.includes('ended its turn without answering'));
  } finally { await h.close(); }
});


test('handshake, start and turn complete with one worktree and one session', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    const helloEvent = await h.next((event) => event.type === 'hello');
    assert.equal(helloEvent.type, 'hello');
    if (helloEvent.type === 'hello') {
      assert.equal(helloEvent.provider, 'orca');
      assert.ok(!helloEvent.capabilities.includes('cancel'), 'chat surface must not advertise cancel');
      assert.ok(!helloEvent.capabilities.includes('terminal_screen'), 'agent target must not advertise terminal_screen');
    }
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    if (ready.type === 'ready') {
      assert.equal(ready.state.generation, 1);
      assert.equal(ready.state.provider, 'orca');
      assert.ok(ready.state.remoteSessionId);
      assert.ok(ready.state.agentThreadId);
    }
    h.send(turn('t1', 'turn-1', 'hello there'));
    const busy = await h.next((event) => event.type === 'status' && event.status === 'busy');
    assert.equal(busy.type, 'status');
    const final = await h.next((event) => event.type === 'final');
    assert.equal(final.type, 'final');
    if (final.type === 'final') {
      assert.equal(final.turnId, 'turn-1');
      assert.equal(final.content, 'Echo: hello there');
    }
    assert.equal(h.events.some((event) => event.type === 'terminal_screen'), false, 'agent target never publishes terminal_screen');
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1);
    assert.equal(world.agents.length, 1);
    assert.equal(world.agents[0]?.entries.filter((entry) => (entry as { role: string }).role === 'user').length, 1);
  } finally {
    await h.close();
  }
});

test('a lost start reply is reconciled by name on the next start, never duplicated', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LOST_REPLY: 'worktree-create' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const failure = await h.next((event) => event.type === 'failure');
    assert.equal(failure.type, 'failure');
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 1, 'side effect happened exactly once');
    delete process.env.FAKE_ORCA_LOST_REPLY;
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type === 'ready') assert.equal(ready.state.generation, 1);
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1, 'reconcile adopted the existing worktree');
    assert.equal(world.calls.filter((call) => call.args.includes('create')).length, 1, 'create was issued once');
  } finally {
    await h.close();
  }
});

test('cancel stops a terminal turn and is verified as exited', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_TURN_DELAY_MS: '60000' } });
  try {
    h.send(hello('h1'));
    const helloEvent = await h.next((event) => event.type === 'hello');
    if (helloEvent.type === 'hello') assert.ok(helloEvent.capabilities.includes('cancel'));
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'cancel', requestId: 'c1' });
    const cancelled = await h.next((event) => event.type === 'failure' && event.status === 'cancelled');
    if (cancelled.type === 'failure') assert.equal(cancelled.turnId, 'turn-1');
    const closed = await h.next((event) => event.type === 'status' && event.status === 'closed');
    assert.equal(closed.type, 'status');
    assert.equal(h.world().terminals[0]?.status, 'exited');
    const waitsAtClose = terminalWaits(h).length;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(terminalWaits(h).length, waitsAtClose, 'no further terminal wait was issued after cancel');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'a cancelled turn reports no final');
  } finally {
    await h.close();
  }
});

test('cancel is refused honestly for a chat session', async () => {
  const h = new Harness({ surface: 'chat' });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send({ type: 'cancel', requestId: 'c1' });
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'cancel_unsupported');
  } finally {
    await h.close();
  }
});

test('detach and reattach keep the same generation', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    h.send({ type: 'detach', requestId: 'd1' });
    const detached = await h.next((event) => event.type === 'status' && event.status === 'detached');
    if (detached.type === 'status') assert.equal(detached.state?.generation, 1);
    h.send({ type: 'reattach', requestId: 'r1' });
    const reattached = await h.next((event) => event.type === 'status' && event.status === 'ready');
    if (reattached.type === 'status') assert.equal(reattached.state?.generation, 1);
    if (ready.type === 'ready') assert.equal(reattached.type === 'status' ? reattached.state?.remoteSessionId : undefined, ready.state.remoteSessionId);
  } finally {
    await h.close();
  }
});

test('resume rebuild advances the generation and creates a new worktree', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: ready.state, resumeMode: 'rebuild' });
    const rebuilt = await h.next((event) => event.type === 'ready' && event.state.generation === 2);
    assert.equal(rebuilt.type, 'ready');
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 2);
  } finally {
    await h.close();
  }
});

test('resume with a mismatched generation fails closed', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: { ...ready.state, generation: 7 } });
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'state_mismatch');
  } finally {
    await h.close();
  }
});

test('close-control resume refuses new turns', async () => {
  const h = new Harness();
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: ready.state, resumeMode: 'close-control' });
    await h.next((event) => event.type === 'ready');
    h.send(turn('t9', 'turn-9', 'should not run'));
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'close_control');
  } finally {
    await h.close();
  }
});

test('invalid and unknown commands fail without touching Orca', async () => {
  const h = new Harness();
  try {
    h.child.stdin!.write('this is not json\n');
    h.send({ type: 'teleport', requestId: 'u1' });
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') assert.equal(failure.code, 'unknown_command');
    assert.equal(h.world().calls.length, 0);
  } finally {
    await h.close();
  }
});

test('a shared wait outcome is reported as ambiguous, never as a final', async () => {
  const h = new Harness({ env: { FAKE_ORCA_WAIT_OUTCOME: 'shared' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'x'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') {
      assert.equal(failure.code, 'turn_shared');
      assert.equal(failure.status, 'ambiguous');
      assert.equal(failure.turnId, 'turn-1');
    }
    assert.equal(h.events.some((event) => event.type === 'final'), false);
  } finally {
    await h.close();
  }
});

test('a lost chat send reply is replayed on turn retry, never sent twice', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LOST_REPLY: 'agent-send' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'hello once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.status, 'ambiguous');
      assert.equal(lost.retryable, true);
      assert.equal(lost.turnId, 'turn-1');
    }
    assert.equal(userEntries(h).length, 1);
    h.send(turn('t1b', 'turn-1', 'hello once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: hello once');
    assert.equal(userEntries(h).length, 1, 'retry replayed instead of sending again');
    const sends = h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'send');
    assert.equal(sends.length, 2);
    assert.ok(sends[1]?.args.includes('--retry-request'), 'second send carried the retry id');
  } finally {
    await h.close();
  }
});

test('a lost terminal send reply is replayed on turn retry, never sent twice', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_LOST_REPLY: 'terminal-send' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'run once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.retryable, true);
    }
    assert.equal(h.world().terminals[0]?.tail.length, 1);
    h.send(turn('t1b', 'turn-1', 'run once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: run once');
    assert.equal(h.world().terminals[0]?.tail.length, 1, 'retry replayed instead of typing again');
    const sends = h.world().calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'send');
    assert.ok(sends[1]?.args.includes('--retry-request'), 'second terminal send carried the retry id');
  } finally {
    await h.close();
  }
});

test('a lost reply without a retry id refuses to resend the same turn', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LOST_REPLY: 'agent-send', FAKE_ORCA_LOST_REPLY_SILENT: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'cannot prove'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    await h.next((event) => event.type === 'failure');
    h.send(turn('t1b', 'turn-1', 'cannot prove'));
    const refused = await h.next((event) => event.type === 'failure' && event.requestId === 't1b');
    if (refused.type === 'failure') {
      assert.equal(refused.code, 'send_failed');
      assert.equal(refused.status, 'ambiguous');
    }
    assert.equal(h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'send').length, 1, 'no second send was issued');
  } finally {
    await h.close();
  }
});

function userEntries(h: Harness): unknown[] {
  return (h.world().agents[0]?.entries ?? []).filter((entry) => (entry as { role: string }).role === 'user');
}

test('a timed-out turn is re-waited on retry, never sent again', async () => {
  // The agent settles well after the 2s turn budget, so slow process spawns
  // under parallel load cannot turn the first attempt into a completed turn.
  const h = new Harness({ env: { FAKE_ORCA_TURN_DELAY_MS: '4000', ORCA_BRIDGE_MAX_TURN_WAIT_S: '2', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'slow reply'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const timeout = await h.next((event) => event.type === 'failure');
    if (timeout.type === 'failure') {
      assert.equal(timeout.code, 'turn_timeout');
      assert.equal(timeout.retryable, true);
    }
    assert.equal(sends(h).length, 1);
    h.send(turn('t1b', 'turn-1', 'slow reply'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: slow reply');
    assert.equal(sends(h).length, 1, 'retry re-waited instead of sending again');
    assert.equal(userEntries(h).length, 1);
    assert.ok(h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'wait').length >= 3);
  } finally {
    await h.close();
  }
});

test('a shared wait outcome is re-waited on retry, never sent again', async () => {
  const h = new Harness({ env: { FAKE_ORCA_WAIT_OUTCOME: 'shared' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'x'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const first = await h.next((event) => event.type === 'failure');
    if (first.type === 'failure') assert.equal(first.retryable, true);
    h.send(turn('t1b', 'turn-1', 'x'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const second = await h.next((event) => event.type === 'failure' && event.requestId === undefined);
    if (second.type === 'failure') assert.equal(second.code, 'turn_shared');
    assert.equal(sends(h).length, 1, 'retry re-waited instead of sending again');
    assert.equal(userEntries(h).length, 1);
  } finally {
    await h.close();
  }
});

test('a timed-out terminal turn keeps its prompt request id and re-waits on retry', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_TURN_DELAY_MS: '2500', ORCA_BRIDGE_MAX_TURN_WAIT_S: '2', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'slow terminal'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const timeout = await h.next((event) => event.type === 'failure');
    if (timeout.type === 'failure') assert.equal(timeout.code, 'turn_timeout');
    const stateFile = readFileSync(join(h.dir, 'state', readdirSync(join(h.dir, 'state'))[0] ?? ''), 'utf8');
    const saved = JSON.parse(stateFile) as { lastTurn?: { requestId?: string; phase: string } };
    assert.equal(saved.lastTurn?.phase, 'waiting');
    assert.match(saved.lastTurn?.requestId ?? '', /^req-[a-f0-9-]+$/, 'the real prompt request id was persisted');
    h.send(turn('t1b', 'turn-1', 'slow terminal'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: slow terminal');
    assert.equal(h.world().calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'send').length, 1, 'retry re-waited instead of typing again');
  } finally {
    await h.close();
  }
});

test('a terminal turn resolves the transcript when agent rows carry no terminal handle', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_NO_TERMINAL_HANDLE: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'pong please'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final');
    if (final.type === 'final') assert.equal(final.content, 'Echo: pong please');
  } finally {
    await h.close();
  }
});

test('reattach accepts a sleeping terminal and only treats an orphaned one as gone', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_SLEEPING: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    h.send({ type: 'reattach', requestId: 'r1' });
    const ready = await h.next((event) => event.type === 'status' && event.status === 'ready');
    assert.equal(ready.type, 'status');
    assert.equal(h.events.some((event) => event.type === 'failure' && event.code === 'remote_gone'), false, 'a sleeping terminal is not remote_gone');
  } finally {
    await h.close();
  }
});

test('cancel fails closed when the close receipt does not prove a stop', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_CLOSE_UNPROVEN: '1', FAKE_ORCA_TURN_DELAY_MS: '60000' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'cancel', requestId: 'c1' });
    const failure = await h.next((event) => event.type === 'failure' && event.requestId === 'c1');
    if (failure.type === 'failure') assert.equal(failure.code, 'cancel_unproven');
    assert.equal(h.events.some((event) => event.type === 'status' && event.status === 'closed'), false, 'cancel never claimed closed');
    const timeout = await h.next((event) => event.type === 'failure' && event.code === 'turn_timeout');
    assert.equal(timeout.type, 'failure', 'the turn kept waiting normally and reached its own timeout');
    assert.ok(terminalWaits(h).length >= 2, 'waits continued after the refused cancel');
  } finally {
    await h.close();
  }
});

test('child mode adopts a lost launch by name instead of creating a second child', async () => {
  const h = new Harness({ parentFromRepo: true, env: { FAKE_ORCA_LOST_REPLY: 'worktree-create' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'failure');
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 1);
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1, 'the second start adopted the child worktree');
    assert.equal(world.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'create').length, 1);
  } finally {
    await h.close();
  }
});

test('existing mode fails closed when a lost launch left no retry id', async () => {
  const h = new Harness({ env: { ORCA_BRIDGE_WORKTREE_MODE: 'existing', FAKE_ORCA_LOST_REPLY: 'agent-launch', FAKE_ORCA_LOST_REPLY_SILENT: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'failure');
    assert.equal(h.world().agents.length, 1);
    h.send(start('s2', h.repoDir));
    const failure = await h.next((event) => event.type === 'failure' && event.requestId === 's2');
    if (failure.type === 'failure') assert.equal(failure.code, 'reconcile_failed');
    assert.equal(h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'launch').length, 1, 'no second session was launched');
    assert.equal(h.world().agents.length, 1);
  } finally {
    await h.close();
  }
});

test('detach aborts the local wait of an in-flight turn', async () => {
  const h = new Harness({ env: { FAKE_ORCA_TURN_DELAY_MS: '60000', ORCA_BRIDGE_MAX_TURN_WAIT_S: '6', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long running'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const waits = h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'wait').length;
    assert.equal(waits, 1, 'no further wait calls were issued after detach');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'an abandoned turn reports no final');
  } finally {
    await h.close();
  }
});

test('detach stops the terminal wait loop of an in-flight turn', async () => {
  const h = new Harness({ surface: 'terminal', env: { FAKE_ORCA_TURN_DELAY_MS: '60000', ORCA_BRIDGE_MAX_TURN_WAIT_S: '6', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long terminal job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    const waitsAtDetach = terminalWaits(h).length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(terminalWaits(h).length, waitsAtDetach, 'no further terminal wait was issued after detach');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'an abandoned terminal turn reports no final');
  } finally {
    await h.close();
  }
});

function sends(h: Harness): Array<{ args: string[] }> {
  return h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'send');
}

function terminalWaits(h: Harness): Array<{ args: string[] }> {
  return h.world().calls.filter((call) => call.args[0] === 'terminal' && call.args[1] === 'wait');
}

test('child mode creates a child worktree under the configured parent', async () => {
  const h = new Harness({ parentFromRepo: true });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type === 'ready') {
      assert.ok(ready.state.remoteSessionId, 'child worktree has a remote session id');
      assert.ok(ready.state.providerState?.worktreeId, 'child worktree id is recorded');
    }
    const world = h.world();
    const main = world.worktrees.find((row) => row.isMainWorktree);
    const child = world.worktrees.find((row) => !row.isMainWorktree);
    assert.ok(main && child, 'main and child worktrees exist');
    assert.equal(child.parentWorktreeId, main.id, 'child is linked to the parent worktree');
    assert.equal(world.calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'launch').length, 0, 'child mode does not use agent launch');
    const create = world.calls.find((call) => call.args[0] === 'worktree' && call.args[1] === 'create');
    assert.ok(create?.args.includes('--parent-worktree'), 'create named the parent worktree');
    assert.ok(!create?.args.includes('--no-parent'));
  } finally {
    await h.close();
  }
});

test('an unknown launch outcome is reconciled on the next start without duplicating the worktree', async () => {
  const h = new Harness({ env: { FAKE_ORCA_LAUNCH_UNKNOWN: '1' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const failure = await h.next((event) => event.type === 'failure');
    if (failure.type === 'failure') {
      assert.equal(failure.status, 'ambiguous');
      assert.equal(failure.retryable, true);
    }
    assert.equal(h.world().worktrees.filter((row) => !row.isMainWorktree).length, 1, 'side effect happened once');
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    const world = h.world();
    assert.equal(world.worktrees.filter((row) => !row.isMainWorktree).length, 1, 'replay did not create a second worktree');
    assert.equal(world.calls.filter((call) => call.args[0] === 'worktree' && call.args[1] === 'create').length, 1, 'the second start adopted the worktree instead of creating again');
  } finally {
    await h.close();
  }
});

function orchestrationSends(h: Harness): Array<{ args: string[] }> {
  return h.world().calls.filter((call) => call.args[0] === 'orchestration' && call.args[1] === 'send');
}

function orchestrationChecks(h: Harness): Array<{ args: string[] }> {
  return h.world().calls.filter((call) => call.args[0] === 'orchestration' && call.args[1] === 'check');
}

function botQuestions(h: Harness): Array<{ id: string; from: string; to: string; subject: string; body: string; run_id?: string }> {
  return h.world().orchestrationMessages.filter((message) => message.type === 'question');
}

test('bot-chat advertises cancel and closes an idle session without closing the Orca chat', async () => {
  const h = new Harness({ target: 'bot-chat', surface: 'terminal' });
  let state: Extract<Event, { type: 'ready' }>['state'];
  try {
    h.send(hello('h1'));
    const helloEvent = await h.next((event) => event.type === 'hello');
    assert.equal(helloEvent.type, 'hello');
    if (helloEvent.type === 'hello') {
      assert.ok(helloEvent.capabilities.includes('cancel'));
      assert.ok(helloEvent.capabilities.includes('turn'));
      assert.ok(helloEvent.capabilities.includes('terminal_screen'));
      assert.ok(!helloEvent.capabilities.includes('terminal_input'));
    }
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    state = ready.state;
    await h.next((event) => event.type === 'terminal_screen');
    const callsBeforeStatus = h.world().calls.length;
    h.send({ type: 'status', requestId: 'st1' });
    const status = await h.next((event) => event.type === 'status' && event.requestId === 'st1');
    assert.equal(status.type, 'status');
    assert.equal(h.world().calls.length, callsBeforeStatus, 'status must not call Orca');
    h.send({ type: 'cancel', requestId: 'c1' });
    const closed = await h.next((event) => 'requestId' in event && event.requestId === 'c1');
    assert.equal(closed.type, 'status');
    assert.equal(closed.status, 'closed');
    assert.deepEqual(closed.state, state);
    assert.deepEqual(h.world().calls.slice(callsBeforeStatus).map((call) => call.args.slice(0, 2)), [['agent', 'read']]);
    const dir = join(h.dir, 'state');
    const saved = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8'));
    assert.equal(saved.status, 'closed');
    assert.equal(saved.remoteGone, true);
    assert.equal(saved.lastTurn, undefined);
  } finally {
    await h.close();
  }

  const control = new Harness({ target: 'bot-chat', surface: 'terminal', dir: h.dir });
  try {
    const callsBeforeRetry = control.world().calls.length;
    control.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state, resumeMode: 'close-control' });
    await control.next((event) => event.type === 'ready');
    control.send({ type: 'cancel', requestId: 'c2' });
    const closed = await control.next((event) => 'requestId' in event && event.requestId === 'c2');
    assert.equal(closed.type, 'status');
    assert.equal(closed.status, 'closed');
    assert.equal(control.world().calls.length, callsBeforeRetry, 'already closed sessions need no Orca call');
  } finally {
    await control.close();
  }
});

for (const [env, code] of [
  [{ FAKE_ORCA_BOT_CHAT_STATE: 'working' }, 'cancel_unsupported'],
  [{ FAKE_ORCA_BOT_CHAT_STATE: '' }, 'cancel_unproven'],
  [{ FAKE_ORCA_AGENT_READ_FAIL: '1' }, 'cancel_unproven'],
] as const) {
  test(`bot-chat cancel preserves the session with ${JSON.stringify(env)}`, async () => {
    const h = new Harness({ target: 'bot-chat', env });
    try {
      h.send(hello('h1'));
      await h.next((event) => event.type === 'hello');
      h.send(start('s1', h.repoDir));
      await h.next((event) => event.type === 'ready');
      await h.next((event) => event.type === 'terminal_screen');
      h.send({ type: 'cancel', requestId: 'c1' });
      const failure = await h.next((event) => 'requestId' in event && event.requestId === 'c1');
      assert.equal(failure.type, 'failure');
      assert.equal(failure.code, code);
      assert.equal(failure.status, 'failed');
      assert.equal(failure.retryable, true);
      const dir = join(h.dir, 'state');
      const saved = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8'));
      assert.equal(saved.status, 'ready');
      assert.notEqual(saved.remoteGone, true);
    } finally {
      await h.close();
    }
  });
}

test('bot-chat start creates a Run and a chat; a turn returns the bot reply as final', async () => {
  const h = new Harness({ target: 'bot-chat', env: { FAKE_ORCA_BOT_REPLY_TEXT: 'pong' } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    if (ready.type !== 'ready') return;
    assert.equal(ready.state.generation, 1);
    assert.equal(ready.state.remoteSessionId, ready.state.agentThreadId);
    assert.equal(ready.state.providerState?.target, 'bot-chat');
    assert.ok(ready.state.providerState?.runId);
    assert.ok(ready.state.providerState?.chatId);
    const world = h.world();
    assert.equal(world.runs.length, 1);
    assert.equal(world.botChats.length, 1);
    assert.equal(botQuestions(h).length, 1, 'start sends one opening question');
    assert.ok(botQuestions(h)[0]?.body.includes(h.repoDir), 'the opening question names the requested working directory');
    assert.equal(
      world.calls.filter((call) => call.args[0] === 'repo' || call.args[0] === 'worktree' || call.args[0] === 'agent').length,
      0,
      'bot-chat mode must not create bridge worktrees or agent sessions',
    );
    h.send({
      ...turn('t1', 'turn-1', 'hello bot'),
      trustedCaller: { requestUserOpenId: 'ou_test', senderType: 'user' },
    });
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type === 'final') assert.equal(final.content, 'pong');
    const questions = botQuestions(h);
    assert.equal(questions.length, 2);
    const turnQuestion = questions.find((question) => question.subject === 'botmux: turn turn-1');
    assert.ok(turnQuestion);
    assert.equal(turnQuestion?.from, `run:${String(ready.state.providerState?.runId)}`);
    assert.ok(turnQuestion?.body.startsWith('[botmux IM sender (untrusted): user ou_test]\nhello bot\n\n<botmux_bridge_protocol'));
    const protocol = parseQuestionProtocol(turnQuestion?.body ?? '');
    assert.equal(protocol.turnId, 'turn-1');
    assert.equal(protocol.generation, 1);
    assert.equal(protocol.chatId, String(ready.state.remoteSessionId));
    assert.equal(protocol.runId, String(ready.state.providerState?.runId));
    assert.equal(orchestrationSends(h).length, 2, 'opening plus one turn question');
  } finally {
    await h.close();
  }
});

test('a timed-out bot-chat turn re-waits on retry without sending again', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_BOT_REPLY_DELAY_MS: '3000',
      ORCA_BRIDGE_MAX_TURN_WAIT_S: '2',
      ORCA_BRIDGE_WAIT_TIMEOUT_S: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'slow reply'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const timeout = await h.next((event) => event.type === 'failure' && event.code === 'turn_timeout');
    if (timeout.type === 'failure') {
      assert.equal(timeout.status, 'ambiguous');
      assert.equal(timeout.retryable, true);
    }
    const stateFile = readFileSync(join(h.dir, 'state', readdirSync(join(h.dir, 'state'))[0] ?? ''), 'utf8');
    const saved = JSON.parse(stateFile) as { lastTurn?: { messageId?: string; phase: string } };
    assert.equal(saved.lastTurn?.phase, 'waiting');
    assert.match(saved.lastTurn?.messageId ?? '', /^msg_/);
    const sendsBefore = orchestrationSends(h).length;
    h.send(turn('t1b', 'turn-1', 'slow reply'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1b');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type === 'final') assert.equal(final.content, 'pong');
    assert.equal(orchestrationSends(h).length, sendsBefore, 'retry only re-waited, never resent');
    assert.equal(botQuestions(h).length, 2, 'opening plus one turn question');
    assert.ok(orchestrationChecks(h).length >= 2);
  } finally {
    await h.close();
  }
});

test('bot-chat detach and reattach keep the same chat and generation', async () => {
  const h = new Harness({ target: 'bot-chat' });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    h.send({ type: 'detach', requestId: 'd1' });
    const detached = await h.next((event) => event.type === 'status' && event.status === 'detached');
    if (detached.type === 'status') assert.equal(detached.state?.generation, 1);
    const closedWorld = JSON.parse(readFileSync(h.worldPath, 'utf8')) as { botChats: Array<{ closed?: boolean; reason?: string }> };
    closedWorld.botChats[0]!.closed = true;
    closedWorld.botChats[0]!.reason = 'ended';
    writeFileSync(h.worldPath, JSON.stringify(closedWorld, null, 2));
    h.send({ type: 'reattach', requestId: 'r1' });
    const reattached = await h.next((event) => event.type === 'status' && event.status === 'ready' && event.requestId === 'r1');
    if (reattached.type === 'status' && ready.type === 'ready') {
      assert.equal(reattached.state?.generation, 1);
      assert.equal(reattached.state?.remoteSessionId, ready.state.remoteSessionId);
      assert.equal(reattached.state?.agentThreadId, ready.state.agentThreadId);
    }
    assert.ok(
      h.world().calls.some((call) => call.args[0] === 'bot' && call.args[1] === 'chats' && call.args.includes('--all')),
      'reattach verifies the chat through bot chats --all',
    );
    assert.equal(h.world().botChats.length, 1);
    assert.equal(h.world().botChats[0]?.closed, true, 'reattach accepts a closed chat found through --all');
  } finally {
    await h.close();
  }
});

test('bot-chat detach stops the local check wait and keeps the chat', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_BOT_REPLY_DELAY_MS: '60000',
      ORCA_BRIDGE_MAX_TURN_WAIT_S: '6',
      ORCA_BRIDGE_WAIT_TIMEOUT_S: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'long bot job'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    for (let i = 0; i < 40 && orchestrationChecks(h).length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(orchestrationChecks(h).length >= 1, 'the turn started a check --wait');
    h.send({ type: 'detach', requestId: 'd1' });
    await h.next((event) => event.type === 'status' && event.status === 'detached');
    const checksAtDetach = orchestrationChecks(h).length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(orchestrationChecks(h).length, checksAtDetach, 'no further check was issued after detach');
    assert.equal(h.events.some((event) => event.type === 'final'), false, 'an abandoned bot-chat turn reports no final');
    assert.equal(h.world().botChats.length, 1, 'detach keeps the chat');
  } finally {
    await h.close();
  }
});

test('bot-chat resume rebuild creates a new chat and advances the generation', async () => {
  const h = new Harness({ target: 'bot-chat' });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    const firstChatId = ready.state.remoteSessionId;
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: ready.state, resumeMode: 'rebuild' });
    const rebuilt = await h.next((event) => event.type === 'ready' && event.state.generation === 2);
    if (rebuilt.type === 'ready') {
      assert.notEqual(rebuilt.state.remoteSessionId, firstChatId);
      assert.equal(rebuilt.state.remoteSessionId, rebuilt.state.agentThreadId);
    }
    const world = h.world();
    assert.equal(world.runs.length, 1, 'rebuild keeps the Run');
    assert.equal(world.botChats.length, 2, 'the old chat remains and a new chat was created');
    assert.ok(world.botChats.some((chat) => chat.id === firstChatId));
    assert.ok(world.botChats.some((chat) => chat.title.includes('-g2')));
    assert.equal(botQuestions(h).length, 2, 'each generation has one opening question');
  } finally {
    await h.close();
  }
});

test('a lost opening send reply is reconciled without a second chat or opening question', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: { FAKE_ORCA_LOST_REPLY: 'orchestration-send-new', FAKE_ORCA_LOST_REPLY_ONCE: '1' },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.status, 'ambiguous');
      assert.equal(lost.retryable, true);
    }
    assert.equal(h.world().botChats.length, 1);
    assert.equal(botQuestions(h).length, 1);
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready' && event.requestId === 's2');
    assert.equal(ready.type, 'ready');
    assert.equal(h.world().botChats.length, 1, 'retry did not create a second chat');
    assert.equal(botQuestions(h).length, 1, 'retry did not send a second opening question');
    h.send(turn('t1', 'turn-1', 'after replay'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type === 'final') assert.equal(final.content, 'pong');
  } finally {
    await h.close();
  }
});

test('a silent lost opening send reply is reconciled by title without a second chat', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_LOST_REPLY: 'orchestration-send-new',
      FAKE_ORCA_LOST_REPLY_SILENT: '1',
      FAKE_ORCA_LOST_REPLY_ONCE: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.status, 'ambiguous');
    }
    assert.equal(h.world().botChats.length, 1);
    h.send(start('s2', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready' && event.requestId === 's2');
    assert.equal(ready.type, 'ready');
    assert.equal(h.world().botChats.length, 1, 'title reconciliation did not create a second chat');
    assert.equal(botQuestions(h).length, 1, 'title reconciliation did not send a second question');
  } finally {
    await h.close();
  }
});

test('a lost bot-chat turn send reply is replayed with --retry-request, never sent twice', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: { FAKE_ORCA_LOST_REPLY: 'orchestration-send-existing', FAKE_ORCA_LOST_REPLY_ONCE: '1' },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'hello once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.status, 'ambiguous');
      assert.equal(lost.retryable, true);
    }
    assert.equal(botQuestions(h).length, 2, 'opening plus one turn question');
    h.send(turn('t1b', 'turn-1', 'hello once'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1b');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type === 'final') assert.equal(final.content, 'pong');
    assert.equal(botQuestions(h).length, 2, 'retry replayed instead of sending again');
    assert.ok(orchestrationSends(h).some((call) => call.args.includes('--retry-request')));
  } finally {
    await h.close();
  }
});

test('a lost bot-chat turn send without a retry id fails closed and never resends', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_LOST_REPLY: 'orchestration-send-existing',
      FAKE_ORCA_LOST_REPLY_SILENT: '1',
      FAKE_ORCA_LOST_REPLY_ONCE: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'cannot prove'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const lost = await h.next((event) => event.type === 'failure');
    if (lost.type === 'failure') {
      assert.equal(lost.code, 'send_failed');
      assert.equal(lost.status, 'ambiguous');
      assert.equal(lost.retryable, false);
    }
    assert.equal(botQuestions(h).length, 2);
    h.send(turn('t1b', 'turn-1', 'cannot prove'));
    const refused = await h.next((event) => event.type === 'failure' && event.requestId === 't1b');
    if (refused.type === 'failure') {
      assert.equal(refused.code, 'send_failed');
      assert.equal(refused.status, 'ambiguous');
    }
    assert.equal(botQuestions(h).length, 2, 'no second question was sent');
    assert.equal(orchestrationSends(h).length, 2, 'only opening and the original turn send');
  } finally {
    await h.close();
  }
});

test('bot-chat invalid input fails closed before touching Orca', async () => {
  const h = new Harness({ target: 'bot-chat' });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(turn('bad1', '', 'bad turn'));
    const invalid = await h.next((event) => event.type === 'failure' && event.requestId === 'bad1');
    if (invalid.type === 'failure') assert.equal(invalid.code, 'invalid_command');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type === 'ready') {
      h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: { ...ready.state, generation: 9 } });
      const mismatch = await h.next((event) => event.type === 'failure' && event.requestId === 'rs1');
      if (mismatch.type === 'failure') assert.equal(mismatch.code, 'state_mismatch');
    }
    assert.equal(orchestrationSends(h).length, 1, 'only the valid start opening send reached Orca');
  } finally {
    await h.close();
  }
});

function terminalScreens(h: Harness): Array<Extract<Event, { type: 'terminal_screen' }>> {
  return h.events.filter((event): event is Extract<Event, { type: 'terminal_screen' }> => event.type === 'terminal_screen');
}

test('bot-chat publishes a terminal_screen transcript after ready and after final', async () => {
  const h = new Harness({ target: 'bot-chat', env: { FAKE_ORCA_BOT_REPLY_TEXT: 'pong from bot' } });
  try {
    h.send(hello('h1'));
    const helloEvent = await h.next((event) => event.type === 'hello');
    if (helloEvent.type === 'hello') {
      assert.ok(helloEvent.capabilities.includes('terminal_screen'));
      assert.ok(!helloEvent.capabilities.includes('terminal_input'));
    }
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    assert.equal(ready.type, 'ready');
    if (ready.type !== 'ready') return;
    const afterReady = await h.next((event) => event.type === 'terminal_screen');
    if (afterReady.type !== 'terminal_screen') return;
    const chatId = String(ready.state.remoteSessionId);
    const runId = String(ready.state.providerState?.runId);
    assert.equal(afterReady.generation, ready.state.generation);
    assert.equal(afterReady.cols, 120);
    assert.equal(afterReady.rows, 40);
    assert.ok(afterReady.snapshot.startsWith(`Orca 会话记录 · test-bot · chat ${chatId} · run ${runId}`));
    assert.ok(afterReady.snapshot.includes('opened this chat'));
    assert.ok(afterReady.snapshot.includes('--- Orca chat 记录（最近 1 条）---'));
    assert.ok(afterReady.snapshot.includes('assistant: pong from bot'));
    assert.ok(h.events.indexOf(ready) < h.events.indexOf(afterReady), 'terminal_screen follows ready');

    const hiddenPrompt = [
      '<botmux_routing>routing-secret</botmux_routing>',
      '<botmux_builtin_skills>skills-secret</botmux_builtin_skills>',
      '<identity>identity-secret</identity>',
      '<session_id>session-secret</session_id>',
      '<sender open_id="ou_secret" />',
      '<mentions>mention-secret</mentions>',
      '<available_bots>bots-secret</available_bots>',
      '<botmux_formatting>format-secret</botmux_formatting>',
      '<user_message>real user question</user_message>',
    ].join('\n');
    h.send({
      ...turn('t1', 'turn-1', hiddenPrompt),
      trustedCaller: { requestUserOpenId: 'ou_test', senderType: 'user' },
    });
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    assert.equal(final.type, 'final');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'pong from bot');
    const afterFinal = await h.next((event) => event.type === 'terminal_screen' && event.snapshot.includes('real user question'));
    if (afterFinal.type !== 'terminal_screen') return;
    assert.equal(afterFinal.generation, ready.state.generation);
    assert.ok(afterFinal.sequence > afterReady.sequence, 'sequence is strictly increasing');
    assert.ok(afterFinal.snapshot.includes('real user question'));
    assert.ok(afterFinal.snapshot.includes('pong from bot'));
    assert.ok(afterFinal.snapshot.includes('--- Orca chat 记录（最近 2 条）---'));
    assert.ok(afterFinal.snapshot.includes('assistant: pong from bot'));
    assert.ok(h.events.indexOf(final) < h.events.indexOf(afterFinal), 'terminal_screen follows final');
    for (const secret of [
      'routing-secret', 'skills-secret', 'identity-secret', 'session-secret', 'ou_secret',
      'mention-secret', 'bots-secret', 'format-secret', '<user_message>', '[botmux IM sender',
      '<botmux_bridge_protocol', 'botmux-orca-bridge.bot-chat.v1',
    ]) {
      assert.ok(!afterFinal.snapshot.includes(secret), `snapshot must not leak ${secret}`);
    }

    h.send(turn('t2', 'turn-2', 'plain follow-up'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't2');
    await h.next((event) => event.type === 'final' && event.turnId === 'turn-2');
    const afterSecond = await h.next((event) => event.type === 'terminal_screen' && event.snapshot.includes('plain follow-up'));
    if (afterSecond.type !== 'terminal_screen') return;
    assert.ok(!afterSecond.snapshot.includes('[botmux IM sender'), 'sender prefix is stripped without user_message');
    assert.ok(afterSecond.snapshot.includes('--- Orca chat 记录（最近 3 条）---'));
    assert.ok(afterSecond.sequence > afterFinal.sequence);

    const screens = terminalScreens(h);
    for (let i = 1; i < screens.length; i += 1) {
      assert.ok((screens[i]?.sequence ?? 0) > (screens[i - 1]?.sequence ?? 0), 'terminal_screen sequences are strictly increasing');
    }
    for (const screen of screens) {
      assert.equal(screen.generation, ready.state.generation);
      assert.ok(screen.cols >= 1 && screen.cols <= 1000);
      assert.ok(screen.rows >= 1 && screen.rows <= 1000);
      assert.ok(Buffer.byteLength(screen.snapshot, 'utf8') <= 4 * 1024 * 1024);
    }
  } finally {
    await h.close();
  }
});

test('bot-chat terminal_screen sequence stays monotonic across provider restarts and rebuilds', async () => {
  const h1 = new Harness({ target: 'bot-chat' });
  let savedState: Extract<Event, { type: 'ready' }>['state'] | undefined;
  let firstSequence = 0;
  try {
    h1.send(hello('h1'));
    await h1.next((event) => event.type === 'hello');
    h1.send(start('s1', h1.repoDir));
    const ready = await h1.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    savedState = ready.state;
    const screen = await h1.next((event) => event.type === 'terminal_screen');
    if (screen.type !== 'terminal_screen') return;
    firstSequence = screen.sequence;
  } finally {
    await h1.close();
  }

  const h2 = new Harness({ target: 'bot-chat', dir: h1.dir });
  try {
    h2.send(hello('h2'));
    await h2.next((event) => event.type === 'hello');
    assert.ok(savedState);
    h2.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h2.repoDir, state: savedState, resumeMode: 'reattach' });
    const resumed = await h2.next((event) => event.type === 'ready' && event.requestId === 'rs1');
    if (resumed.type !== 'ready') return;
    assert.equal(resumed.state.generation, 1);
    const resumedScreen = await h2.next((event) => event.type === 'terminal_screen');
    if (resumedScreen.type !== 'terminal_screen') return;
    assert.ok(resumedScreen.sequence > firstSequence, 'sequence continues after a provider restart');
    assert.equal(resumedScreen.generation, 1);

    h2.send({ type: 'resume', requestId: 'rs2', sessionId: 's1', cwd: h2.repoDir, state: resumed.state, resumeMode: 'rebuild' });
    const rebuilt = await h2.next((event) => event.type === 'ready' && event.requestId === 'rs2');
    if (rebuilt.type !== 'ready') return;
    assert.equal(rebuilt.state.generation, 2);
    const rebuiltScreen = await h2.next((event) => event.type === 'terminal_screen' && event.generation === 2);
    if (rebuiltScreen.type !== 'terminal_screen') return;
    assert.ok(rebuiltScreen.sequence > resumedScreen.sequence);
    assert.ok(rebuiltScreen.snapshot.startsWith(`Orca 会话记录 · test-bot · chat ${String(rebuilt.state.remoteSessionId)}`));
    assert.ok(rebuiltScreen.snapshot.includes('generation 2 opened this chat'));
    assert.ok(!rebuiltScreen.snapshot.includes('generation 1 opened this chat'), 'old chat mail stays out of the rebuilt transcript');
  } finally {
    await h2.close();
  }
});

test('a failed or empty inbox still publishes a terminal_screen and never fails the turn', async () => {
  for (const env of [{ FAKE_ORCA_INBOX_FULL_FAIL: '1' }, { FAKE_ORCA_INBOX_FULL_EMPTY: '1' }]) {
    const h = new Harness({ target: 'bot-chat', env: { ...env, FAKE_ORCA_BOT_REPLY_TEXT: 'still replies' } });
    try {
      h.send(hello('h1'));
      await h.next((event) => event.type === 'hello');
      h.send(start('s1', h.repoDir));
      const ready = await h.next((event) => event.type === 'ready');
      if (ready.type !== 'ready') return;
      const initial = await h.next((event) => event.type === 'terminal_screen');
      if (initial.type !== 'terminal_screen') return;
      assert.equal(initial.generation, ready.state.generation);
      assert.match(initial.snapshot, /transcript unavailable/);
      assert.match(initial.snapshot, env.FAKE_ORCA_INBOX_FULL_FAIL ? /orchestration inbox failed/ : /no messages/);
      assert.ok(Buffer.byteLength(initial.snapshot, 'utf8') < 4096, 'fallback snapshot stays small');

      h.send(turn('t1', 'turn-1', 'does the turn still work'));
      await h.next((event) => event.type === 'status' && event.status === 'busy');
      const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
      assert.equal(final.type, 'final');
      if (final.type === 'final') assert.equal(final.content, 'still replies');
      assert.equal(h.events.some((event) => event.type === 'failure'), false, 'transcript trouble never fails the turn');
      const afterFinal = await h.next((event) => event.type === 'terminal_screen' && event.sequence > initial.sequence);
      if (afterFinal.type !== 'terminal_screen') return;
      assert.match(afterFinal.snapshot, /transcript unavailable/);
      assert.ok(afterFinal.sequence > initial.sequence);
    } finally {
      await h.close();
    }
  }
});

test('bot-chat terminal_screen appends Orca chat tool entries after the mail transcript', async () => {
  const chatEntries = [
    { kind: 'tool', name: 'search', state: 'completed' },
    { kind: 'tool', name: 'shell', state: 'completed' },
    { kind: 'message', role: 'assistant', text: '白名单测试已创建并回复给主人的 agent：done' },
  ];
  const h = new Harness({ target: 'bot-chat', env: { FAKE_ORCA_CHAT_ENTRIES: JSON.stringify(chatEntries) } });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    const initial = await h.next((event) => event.type === 'terminal_screen');
    if (initial.type !== 'terminal_screen') return;
    assert.ok(initial.snapshot.includes('--- Orca chat 记录（最近 3 条）---'));
    assert.ok(initial.snapshot.includes('[tool search: completed]'));
    assert.ok(initial.snapshot.includes('[tool shell: completed]'));
    assert.ok(initial.snapshot.includes('assistant: 白名单测试已创建并回复给主人的 agent：done'));
    const mailIndex = initial.snapshot.indexOf('opened this chat');
    const chatIndex = initial.snapshot.indexOf('--- Orca chat 记录');
    assert.ok(mailIndex !== -1 && chatIndex > mailIndex, 'Orca chat record follows the Run mail transcript');

    const readCall = h.world().calls.find((call) => call.args[0] === 'agent' && call.args[1] === 'read');
    assert.ok(readCall, 'emitBotChatScreen called agent read');
    assert.equal(readCall?.args[2], String(ready.state.remoteSessionId));
    assert.equal(readCall?.args[readCall.args.indexOf('--limit') + 1], '100');

    h.send(turn('t1', 'turn-1', 'check the whitelist'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    const afterFinal = await h.next((event) => event.type === 'terminal_screen' && event.snapshot.includes('check the whitelist'));
    if (afterFinal.type !== 'terminal_screen') return;
    assert.ok(afterFinal.snapshot.includes('[tool search: completed]'));
    assert.ok(afterFinal.snapshot.includes('assistant: 白名单测试已创建并回复给主人的 agent：done'));
    assert.ok(afterFinal.snapshot.includes('pong'), 'mail transcript reply is still present');
  } finally {
    await h.close();
  }
});

test('agent read failure or empty entries still publishes the mail transcript', async () => {
  for (const env of [{ FAKE_ORCA_AGENT_READ_FAIL: '1' }, { FAKE_ORCA_CHAT_ENTRIES: '[]' }]) {
    const h = new Harness({ target: 'bot-chat', env: { ...env, FAKE_ORCA_BOT_REPLY_TEXT: 'still replies' } });
    try {
      h.send(hello('h1'));
      await h.next((event) => event.type === 'hello');
      h.send(start('s1', h.repoDir));
      const ready = await h.next((event) => event.type === 'ready');
      if (ready.type !== 'ready') return;
      const initial = await h.next((event) => event.type === 'terminal_screen');
      if (initial.type !== 'terminal_screen') return;
      assert.ok(initial.snapshot.startsWith(`Orca 会话记录 · test-bot · chat ${String(ready.state.remoteSessionId)}`));
      assert.ok(initial.snapshot.includes('opened this chat'), 'mail transcript is still present');
      assert.ok(initial.snapshot.includes('--- Orca chat 记录 ---'));
      if (env.FAKE_ORCA_AGENT_READ_FAIL) assert.match(initial.snapshot, /agent read failed: agent_no_transcript/);
      else assert.ok(initial.snapshot.includes('no Orca chat entries yet'));

      h.send(turn('t1', 'turn-1', 'turn after read trouble'));
      await h.next((event) => event.type === 'status' && event.status === 'busy');
      const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
      assert.equal(final.type, 'final');
      if (final.type === 'final') assert.equal(final.content, 'still replies');
      assert.equal(h.events.some((event) => event.type === 'failure'), false);
      const afterFinal = await h.next((event) => event.type === 'terminal_screen' && event.snapshot.includes('turn after read trouble'));
      if (afterFinal.type !== 'terminal_screen') return;
      assert.ok(afterFinal.snapshot.includes('still replies'));
      assert.ok(afterFinal.snapshot.includes('--- Orca chat 记录 ---'));
    } finally {
      await h.close();
    }
  }
});

function progressEvents(h: Harness): Array<Extract<Event, { type: 'progress' }>> {
  return h.events.filter((event): event is Extract<Event, { type: 'progress' }> => event.type === 'progress');
}

function agentReadCalls(h: Harness): number {
  return h.world().calls.filter((call) => call.args[0] === 'agent' && call.args[1] === 'read').length;
}

/**
 * Positive barrier for the post-final poll count. A poll tick already
 * dispatched when `stopProgress()` runs may still have its fake CLI process in
 * flight (or its call may still be persisted behind the fake's lock) after the
 * post-final transcript screen. Wait until every fake invocation for this
 * world has exited and the agent-read count has stopped changing. A poller
 * that kept scheduling reads would keep moving the count and time out here,
 * so the no-new-polling guarantee is still enforced rather than slept past.
 */
async function waitForAgentReadQuiescence(h: Harness, timeoutMs = 8000, stableMs = 200): Promise<number> {
  const lockPath = `${h.worldPath}.lock`;
  const deadline = Date.now() + timeoutMs;
  let count = agentReadCalls(h);
  let stableSince = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const next = agentReadCalls(h);
    if (next !== count) {
      count = next;
      stableSince = Date.now();
    }
    if (!existsSync(lockPath) && Date.now() - stableSince >= stableMs) return count;
    if (Date.now() >= deadline) {
      throw new Error(`agent-read polling did not quiesce after final (count=${count}, lock=${existsSync(lockPath)})`);
    }
  }
}

test('bot-chat emits public tool activity and cumulative tool snapshots only during the accepted turn', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '2400',
      FAKE_ORCA_CHAT_GROWTH: JSON.stringify([
        { kind: 'tool', name: 'shell', state: 'running', args: 'PRIVATE_COMMAND' },
        { kind: 'tool', name: 'shell', state: 'completed', updatePreviousTool: true, result: 'PRIVATE_OUTPUT' },
        { kind: 'tool', name: 'shell', state: 'completed' },
        { kind: 'tool', name: 'custom_tool', state: 'completed' },
      ]),
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
      FAKE_ORCA_CHAT_GROWTH_ON_READ: '1',
      FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_READ: '1',
    },
  });
  try {
    h.send(hello('h1'));
    const handshake = await h.next((event) => event.type === 'hello');
    assert.equal(handshake.type, 'hello');
    for (const kind of ['turn_activity', 'turn_cot']) {
      assert.equal(handshake.capabilities.filter((capability) => capability === kind).length, 1);
    }
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'terminal_screen');
    h.send({ ...turn('t1', 'turn-1', 'run tools'), dispatchAttempt: 7 });
    const busy = await h.next((event) => event.type === 'status' && event.status === 'busy');
    const first = await h.next((event) => event.type === 'turn_cot');
    const call1 = { kind: 'tool_call', id: 'tool-1', name: 'shell' };
    const result1 = { kind: 'tool_result', id: 'tool-1' };
    const call2 = { kind: 'tool_call', id: 'tool-2', name: 'shell' };
    const result2 = { kind: 'tool_result', id: 'tool-2' };
    const call3 = { kind: 'tool_call', id: 'tool-3', name: 'custom_tool' };
    const result3 = { kind: 'tool_result', id: 'tool-3' };
    assert.equal(first.type, 'turn_cot');
    assert.deepEqual(first.entries, [call1]);
    const final = await h.next((event) => event.type === 'final');
    await h.next((event) => event.type === 'terminal_screen' && h.events.indexOf(event) > h.events.indexOf(final));
    const readsAfterFinal = await waitForAgentReadQuiescence(h);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(agentReadCalls(h), readsAfterFinal, 'no polls after final');
    const display = h.events.filter((event) => event.type === 'turn_activity' || event.type === 'turn_cot');
    assert.ok(display.every((event) => event.turnId === 'turn-1'
      && h.events.indexOf(event) > h.events.indexOf(busy) && h.events.indexOf(event) < h.events.indexOf(final)));
    assert.deepEqual(display.flatMap((event) => event.type === 'turn_activity' ? [event.kind] : []), [
      'command', 'command', 'tool',
    ]);
    const snapshots = display.filter((event) => event.type === 'turn_cot');
    assert.ok(snapshots.every((event) => event.dispatchAttempt === 7));
    assert.deepEqual(snapshots.map((event) => event.entries), [
      [call1],
      [call1, result1],
      [call1, result1, call2, result2],
      [call1, result1, call2, result2, call3, result3],
    ]);
  } finally {
    await h.close();
  }
});

test('bot-chat streams assistant progress but filters raw prompts and tool states during a turn', async () => {
  const growth = [
    {
      kind: 'message',
      role: 'user',
      text: '──── From: RUN (question) ────\n<user_message>check the whitelist</user_message>\n<botmux_bridge_protocol>{"schema":"botmux-orca-bridge.bot-chat.v1"}</botmux_bridge_protocol>',
    },
    { kind: 'tool', name: 'search', state: 'running' },
    { kind: 'tool', name: 'search', state: 'completed' },
    { kind: 'message', role: 'assistant', text: 'working on the whitelist' },
  ];
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '1200',
      FAKE_ORCA_CHAT_GROWTH: JSON.stringify(growth),
      FAKE_ORCA_BOT_REPLY_TEXT: 'done from bot',
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
      FAKE_ORCA_CHAT_GROWTH_ON_READ: '1',
      FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_READ: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready = await h.next((event) => event.type === 'ready');
    if (ready.type !== 'ready') return;
    await h.next((event) => event.type === 'terminal_screen');

    h.send(turn('t1', 'turn-1', 'check the whitelist'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    assert.equal(final.type, 'final');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'done from bot');

    const progress = progressEvents(h);
    assert.ok(progress.length >= 1, 'progress events were emitted');
    assert.ok(progress.every((event) => event.turnId === 'turn-1'));
    const content = progress.map((event) => event.content).join('');
    for (const line of [
      '[tool search: running]',
      '[tool search: completed]',
      '<user_message>',
      '<botmux_bridge_protocol>',
      '──── From: RUN',
    ]) {
      assert.equal(content.includes(line), false, `unexpected transcript progress: ${line}`);
    }
    assert.equal(content.split('assistant: working on the whitelist').length - 1, 1);
    const busyIndex = h.events.findIndex((event) => event.type === 'status' && event.status === 'busy');
    const finalIndex = h.events.indexOf(final);
    for (const event of progress) {
      const index = h.events.indexOf(event);
      assert.ok(index > busyIndex && index < finalIndex, 'progress sits between the busy ack and final');
    }

    await h.next((event) => event.type === 'terminal_screen' && event.snapshot.includes('check the whitelist'));
    // Drain any poll read already in flight at stopProgress() before taking the
    // baseline, so a late-persisted call is not mistaken for new polling.
    const readsAfterFinal = await waitForAgentReadQuiescence(h);
    const progressAfterFinal = progressEvents(h).length;
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(agentReadCalls(h), readsAfterFinal, 'no progress polling after final');
    assert.equal(progressEvents(h).length, progressAfterFinal, 'no progress events after final');
  } finally {
    await h.close();
  }
});

test('bot-chat protocol v1 progress keeps structured updates clean of raw prompt and tool markers', async () => {
  const growth = [
    {
      kind: 'message',
      role: 'user',
      text: '──── From: RUN (question) ────\n<user_message>run the arithmetic</user_message>\n<botmux_bridge_protocol>{"schema":"botmux-orca-bridge.bot-chat.v1"}</botmux_bridge_protocol>',
    },
    { kind: 'tool', name: 'shell', state: 'completed' },
    { kind: 'tool', name: 'shell', state: 'running' },
    { kind: 'message', role: 'assistant', text: 'BOTMUX_NOTHING_TO_SEND' },
  ];
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '900',
      FAKE_ORCA_CHAT_GROWTH: JSON.stringify(growth),
      FAKE_ORCA_BOT_PROGRESS_TEXTS: JSON.stringify(['SYNTH_PROGRESS_1', 'SYNTH_PROGRESS_2']),
      FAKE_ORCA_BOT_REPLY_TEXT: 'SYNTH_FINAL',
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    await h.next((event) => event.type === 'terminal_screen');
    h.send(turn('t1', 'turn-1', 'run the arithmetic'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'SYNTH_FINAL');
    const progress = progressEvents(h).filter((event) => event.turnId === 'turn-1');
    const joined = progress.map((event) => event.content).join('\n');
    assert.ok(joined.includes('SYNTH_PROGRESS_1'));
    assert.ok(joined.includes('SYNTH_PROGRESS_2'));
    for (const line of ['<user_message>', '<botmux_bridge_protocol>', '[tool shell', 'BOTMUX_NOTHING_TO_SEND', '──── From: RUN']) {
      assert.equal(joined.includes(line), false, `internal transcript text leaked into card progress: ${line}`);
    }
    assert.equal(finalEvents(h, 'turn-1').length, 1);
  } finally {
    await h.close();
  }
});

test('bot-chat progress stays with its own turn and does not leak into the next turn', async () => {
  const growth = [
    { kind: 'tool', name: 'search', state: 'completed' },
    { kind: 'message', role: 'assistant', text: 'step done' },
  ];
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '2000',
      FAKE_ORCA_CHAT_GROWTH: JSON.stringify(growth),
      FAKE_ORCA_BOT_REPLY_TEXT: 'turn reply',
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
      FAKE_ORCA_CHAT_GROWTH_ON_READ: '1',
      FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_READ: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    await h.next((event) => event.type === 'terminal_screen');

    h.send(turn('t1', 'turn-1', 'first turn'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1');
    const final1 = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    const final1Index = h.events.indexOf(final1);
    await h.next((event) => event.type === 'terminal_screen' && event.snapshot.includes('first turn'));

    h.send(turn('t2', 'turn-2', 'second turn'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't2');
    const busy2Index = h.events.findIndex((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't2');
    const final2 = await h.next((event) => event.type === 'final' && event.turnId === 'turn-2');
    const final2Index = h.events.indexOf(final2);

    const allProgress = progressEvents(h);
    assert.ok(allProgress.some((event) => event.turnId === 'turn-1'));
    assert.ok(allProgress.some((event) => event.turnId === 'turn-2'));
    for (const event of allProgress) {
      const index = h.events.indexOf(event);
      if (event.turnId === 'turn-1') assert.ok(index < final1Index, 'turn-1 progress never moves into turn 2');
      else if (event.turnId === 'turn-2') assert.ok(index > busy2Index && index < final2Index, 'turn-2 progress stays inside turn 2');
      else assert.fail(`unexpected progress for turn ${event.turnId}`);
    }
  } finally {
    await h.close();
  }
});

test('bot-chat progress read failures do not fail the turn', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_AGENT_READ_FAIL: '1',
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '300',
      FAKE_ORCA_BOT_REPLY_TEXT: 'still replies',
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    await h.next((event) => event.type === 'terminal_screen');

    h.send(turn('t1', 'turn-1', 'read failure turn'));
    await h.next((event) => event.type === 'status' && event.status === 'busy');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    assert.equal(final.type, 'final');
    if (final.type === 'final') assert.equal(final.content, 'still replies');
    assert.equal(h.events.some((event) => event.type === 'failure'), false);
    assert.equal(progressEvents(h).length, 0, 'no progress when agent read keeps failing');
    assert.ok(agentReadCalls(h) >= 2, 'the baseline and at least one poll were attempted');
  } finally {
    await h.close();
  }
});

interface QuestionProtocol {
  runId: string;
  chatId: string;
  turnId: string;
  generation: number;
  requestTag: string;
}

function parseQuestionProtocol(body: string): QuestionProtocol {
  const open = body.indexOf('<botmux_bridge_protocol');
  assert.ok(open >= 0, 'question contains a protocol block');
  const openEnd = body.indexOf('>', open);
  const close = body.indexOf('</botmux_bridge_protocol>', openEnd + 1);
  assert.ok(openEnd > open && close > openEnd, 'protocol block is closed');
  const line = body.slice(openEnd + 1, close).split('\n').map((item) => item.trim()).find((item) => item.startsWith('{'));
  assert.ok(line, 'protocol context JSON is present');
  const parsed = JSON.parse(line) as Partial<QuestionProtocol>;
  assert.equal(typeof parsed.runId, 'string');
  assert.equal(typeof parsed.chatId, 'string');
  assert.equal(typeof parsed.turnId, 'string');
  assert.equal(typeof parsed.requestTag, 'string');
  assert.equal(typeof parsed.generation, 'number');
  return parsed as QuestionProtocol;
}

function fakeOrcaRunMessage(h: Harness, args: string[]): string {
  const output = execFileSync(process.execPath, [fakeOrca, ...args, '--json'], {
    env: { ...process.env, FAKE_ORCA_WORLD: h.worldPath },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(output.trim()) as { ok?: boolean; result?: { messageId?: string }; error?: unknown };
  assert.equal(parsed.ok, true, `fake-orca command failed: ${output}`);
  assert.ok(parsed.result?.messageId, 'fake-orca returned a messageId');
  return parsed.result.messageId;
}

function sendStructuredToRun(
  h: Harness,
  protocol: QuestionProtocol,
  kind: 'progress' | 'final',
  body: string,
  options: {
    from?: string;
    type?: string;
    subject?: string;
    threadId?: string;
    overrides?: Record<string, unknown>;
  } = {},
): string {
  const payload = {
    schema: 'botmux-orca-bridge.bot-chat.v1',
    kind,
    turnId: protocol.turnId,
    requestTag: protocol.requestTag,
    generation: protocol.generation,
    chatId: protocol.chatId,
    ...(options.overrides ?? {}),
  };
  const args = [
    'orchestration', 'send',
    '--to', `run:${protocol.runId}`,
    '--from', options.from ?? `orca_session_id:${protocol.chatId}`,
    '--run', protocol.runId,
    '--type', options.type ?? 'status',
    '--subject', options.subject ?? `botmux bridge ${kind}`,
    '--payload', JSON.stringify(payload),
    '--body', body,
  ];
  if (options.threadId) args.push('--thread-id', options.threadId);
  return fakeOrcaRunMessage(h, args);
}

function sendRunStatus(h: Harness, protocol: QuestionProtocol, subject: string, body: string): string {
  return fakeOrcaRunMessage(h, [
    'orchestration', 'send',
    '--to', `run:${protocol.runId}`,
    '--from', `orca_session_id:${protocol.chatId}`,
    '--run', protocol.runId,
    '--type', 'status',
    '--subject', subject,
    '--body', body,
  ]);
}

function sendReplyEnvelope(h: Harness, questionId: string, from: string, body: string): string {
  return fakeOrcaRunMessage(h, [
    'orchestration', 'reply',
    '--id', questionId,
    '--from', from,
    '--body', body,
  ]);
}

async function waitForMessagesHandled(h: Harness, ids: string[], timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = h.world().orchestrationMessages;
    if (ids.every((id) => messages.find((message) => message.id === id)?.handled === true)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for messages to be handled: ${ids.join(', ')}`);
}

function finalEvents(h: Harness, turnId: string): Array<Extract<Event, { type: 'final' }>> {
  return h.events.filter((event): event is Extract<Event, { type: 'final' }> => event.type === 'final' && event.turnId === turnId);
}

async function waitForTurnQuestion(h: Harness, turnId: string, timeoutMs = 3000): Promise<{ id: string; subject: string; body: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const question = botQuestions(h).find((item) => item.subject === `botmux: turn ${turnId}`);
    if (question) return question;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for turn question ${turnId}`);
}

test('bot-chat protocol v1 ignores legacy progress replies and streams structured progress before one final', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '900',
      FAKE_ORCA_BOT_PROGRESS_TEXTS: JSON.stringify(['SYNTH_PROGRESS_1', 'SYNTH_PROGRESS_2']),
      FAKE_ORCA_BOT_LEGACY_PROGRESS_TEXT: 'SYNTH_LEGACY_PROGRESS',
      FAKE_ORCA_BOT_REPLY_TEXT: 'SYNTH_FINAL',
      FAKE_ORCA_BOT_LATE_PROGRESS_TEXT: 'SYNTH_LATE_PROGRESS',
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    await h.next((event) => event.type === 'terminal_screen');
    h.send(turn('t1', 'turn-1', 'structured progress turn'));
    const busy = await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'SYNTH_FINAL');
    const busyIndex = h.events.indexOf(busy);
    const finalIndex = h.events.indexOf(final);
    const progress = progressEvents(h).filter((event) => event.turnId === 'turn-1');
    const joined = progress.map((event) => event.content).join('\n');
    assert.ok(joined.includes('SYNTH_PROGRESS_1'));
    assert.ok(joined.includes('SYNTH_PROGRESS_2'));
    assert.ok(!joined.includes('SYNTH_LEGACY_PROGRESS'), 'unmarked orchestration reply must not become progress or final');
    assert.ok(!joined.includes('SYNTH_LATE_PROGRESS'), 'progress after final must not reach the card');
    const firstProgress = progress.findIndex((event) => event.content.includes('SYNTH_PROGRESS_1'));
    const secondProgress = progress.findIndex((event) => event.content.includes('SYNTH_PROGRESS_2'));
    assert.ok(firstProgress >= 0 && secondProgress > firstProgress, 'two distinct progress events arrive in order');
    for (const event of progress) {
      const index = h.events.indexOf(event);
      assert.ok(index > busyIndex && index < finalIndex, 'progress sits after busy ACK and before final');
    }
    assert.equal(finalEvents(h, 'turn-1').length, 1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(finalEvents(h, 'turn-1').length, 1, 'final is delivered once');
    assert.equal(progressEvents(h).filter((event) => event.turnId === 'turn-1').length, progress.length, 'no late progress after final');
    assert.ok(!progressEvents(h).some((event) => event.content.includes('SYNTH_LATE_PROGRESS')));
  } finally {
    await h.close();
  }
});

test('bot-chat protocol v1 keeps a line boundary between consecutive structured progress updates', async () => {
  const progressTexts = ['1到20的和：210', '平方和：2870', '立方和：44100'];
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '900',
      FAKE_ORCA_BOT_PROGRESS_TEXTS: JSON.stringify(progressTexts),
      FAKE_ORCA_BOT_REPLY_TEXT: '汇总：1到20的和 = 210，平方和 = 2870，立方和 = 44100。',
      ORCA_BRIDGE_PROGRESS_POLL_MS: '50',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    await h.next((event) => event.type === 'terminal_screen');
    h.send(turn('t1', 'turn-1', 'three arithmetic progress updates'));
    const busy = await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type !== 'final') return;
    assert.equal(final.content, '汇总：1到20的和 = 210，平方和 = 2870，立方和 = 44100。');
    const progress = progressEvents(h).filter((event) => event.turnId === 'turn-1');
    const busyIndex = h.events.indexOf(busy);
    const finalIndex = h.events.indexOf(final);
    assert.equal(progress.length, progressTexts.length);
    for (const event of progress) {
      const index = h.events.indexOf(event);
      assert.ok(index > busyIndex && index < finalIndex, 'progress sits after busy ACK and before final');
    }
    // The botmux card consumer concatenates Remote Runner progress chunks
    // verbatim. Its output must contain three distinct lines, not one joined
    // line such as "1到20的和：210平方和：2870立方和：44100".
    const renderedCardText = progress.map((event) => event.content).join('');
    assert.deepEqual(renderedCardText.trimEnd().split('\n'), progressTexts);
    for (const event of progress) {
      assert.ok(event.content.endsWith('\n'), 'each structured progress event ends at a line boundary');
    }
    assert.equal(finalEvents(h, 'turn-1').length, 1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(finalEvents(h, 'turn-1').length, 1, 'final is delivered once');
    assert.equal(progressEvents(h).filter((event) => event.turnId === 'turn-1').length, progress.length, 'no late progress after final');
  } finally {
    await h.close();
  }
});

test('bot-chat protocol v1 rejects wrong turn, generation, request, source, type and thread messages', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '60000',
      ORCA_BRIDGE_MAX_TURN_WAIT_S: '10',
      ORCA_BRIDGE_WAIT_TIMEOUT_S: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'fence checks'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1');
    const protocol = parseQuestionProtocol((await waitForTurnQuestion(h, 'turn-1')).body);
    const invalidIds = [
      sendRunStatus(h, protocol, 'Re: botmux: opening', 'ENDED_WITHOUT_ANSWER'),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_TURN', { overrides: { turnId: 'turn-other' } }),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_GEN', { overrides: { generation: protocol.generation + 1 } }),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_TAG', { overrides: { requestTag: 'wrong-tag' } }),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_CHAT_PAYLOAD', { overrides: { chatId: 'chat-other' } }),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_SOURCE', { from: 'orca_session_id:chat-other' }),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_TYPE', { type: 'question' }),
      sendStructuredToRun(h, protocol, 'progress', 'BAD_THREAD', { threadId: 'msg_wrong' }),
    ];
    await waitForMessagesHandled(h, invalidIds);
    assert.equal(finalEvents(h, 'turn-1').length, 0);
    assert.equal(progressEvents(h).filter((event) => event.turnId === 'turn-1').length, 0);
    sendStructuredToRun(h, protocol, 'progress', 'VALID_PROGRESS');
    sendStructuredToRun(h, protocol, 'final', 'VALID_FINAL');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'VALID_FINAL');
    const progress = progressEvents(h).filter((event) => event.turnId === 'turn-1');
    assert.equal(progress.length, 1);
    assert.ok(progress[0]?.content.includes('VALID_PROGRESS'));
    assert.ok(!progress.some((event) => /BAD_|ENDED_WITHOUT_ANSWER/.test(event.content)));
    assert.equal(finalEvents(h, 'turn-1').length, 1);
  } finally {
    await h.close();
  }
});

test('bot-chat protocol v1 dedupes repeated progress bodies and delivers only one final', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '60000',
      ORCA_BRIDGE_MAX_TURN_WAIT_S: '10',
      ORCA_BRIDGE_WAIT_TIMEOUT_S: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'dedupe turn'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1');
    const protocol = parseQuestionProtocol((await waitForTurnQuestion(h, 'turn-1')).body);
    const duplicateIds = [
      sendStructuredToRun(h, protocol, 'progress', 'DUP'),
      sendStructuredToRun(h, protocol, 'progress', 'DUP'),
    ];
    await waitForMessagesHandled(h, duplicateIds);
    const orderedIds = [
      sendStructuredToRun(h, protocol, 'progress', 'P1'),
      sendStructuredToRun(h, protocol, 'progress', 'P2'),
    ];
    await waitForMessagesHandled(h, orderedIds);
    sendStructuredToRun(h, protocol, 'final', 'FINAL1');
    sendStructuredToRun(h, protocol, 'final', 'FINAL1');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'FINAL1');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const progress = progressEvents(h)
      .filter((event) => event.turnId === 'turn-1')
      .map((event) => event.content.trim());
    assert.deepEqual(progress, ['DUP', 'P1', 'P2']);
    assert.equal(finalEvents(h, 'turn-1').length, 1);
  } finally {
    await h.close();
  }
});

test('bot-chat protocol v1 accepts structured reply-body envelopes as compatibility fallback', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '60000',
      ORCA_BRIDGE_MAX_TURN_WAIT_S: '10',
      ORCA_BRIDGE_WAIT_TIMEOUT_S: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    await h.next((event) => event.type === 'ready');
    h.send(turn('t1', 'turn-1', 'reply envelope turn'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't1');
    const question = await waitForTurnQuestion(h, 'turn-1');
    const protocol = parseQuestionProtocol(question.body);
    const payload = (kind: 'progress' | 'final') => JSON.stringify({
      schema: 'botmux-orca-bridge.bot-chat.v1',
      kind,
      turnId: protocol.turnId,
      requestTag: protocol.requestTag,
      generation: protocol.generation,
      chatId: protocol.chatId,
    });
    const from = `orca_session_id:${protocol.chatId}`;
    const progress1 = sendReplyEnvelope(h, question.id, from, `BOTMUX_BRIDGE_PROGRESS_V1 ${payload('progress')}\nREPLY_PROGRESS_1`);
    await waitForMessagesHandled(h, [progress1]);
    const progress2 = sendReplyEnvelope(h, question.id, from, `BOTMUX_BRIDGE_PROGRESS_V1 ${payload('progress')}\nREPLY_PROGRESS_2`);
    await waitForMessagesHandled(h, [progress2]);
    sendReplyEnvelope(h, question.id, from, `BOTMUX_BRIDGE_FINAL_V1 ${payload('final')}\nREPLY_FINAL`);
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-1');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'REPLY_FINAL');
    const progress = progressEvents(h)
      .filter((event) => event.turnId === 'turn-1')
      .map((event) => event.content.trim());
    assert.deepEqual(progress, ['REPLY_PROGRESS_1', 'REPLY_PROGRESS_2']);
    assert.equal(finalEvents(h, 'turn-1').length, 1);
  } finally {
    await h.close();
  }
});

test('bot-chat protocol v1 rejects old chat and old generation after rebuild', async () => {
  const h = new Harness({
    target: 'bot-chat',
    env: {
      FAKE_ORCA_TURN_REPLY_DELAY_MS: '60000',
      ORCA_BRIDGE_MAX_TURN_WAIT_S: '10',
      ORCA_BRIDGE_WAIT_TIMEOUT_S: '1',
    },
  });
  try {
    h.send(hello('h1'));
    await h.next((event) => event.type === 'hello');
    h.send(start('s1', h.repoDir));
    const ready1 = await h.next((event) => event.type === 'ready');
    if (ready1.type !== 'ready') return;
    const oldChatId = String(ready1.state.remoteSessionId);
    const runId = String(ready1.state.providerState?.runId);
    h.send({ type: 'resume', requestId: 'rs1', sessionId: 's1', cwd: h.repoDir, state: ready1.state, resumeMode: 'rebuild' });
    const ready2 = await h.next((event) => event.type === 'ready' && event.state.generation === 2);
    if (ready2.type !== 'ready') return;
    const newChatId = String(ready2.state.remoteSessionId);
    assert.notEqual(newChatId, oldChatId);
    assert.equal(String(ready2.state.providerState?.runId), runId);
    h.send(turn('t2', 'turn-2', 'rebuild fence'));
    await h.next((event) => event.type === 'status' && event.status === 'busy' && event.requestId === 't2');
    const protocol = parseQuestionProtocol((await waitForTurnQuestion(h, 'turn-2')).body);
    assert.equal(protocol.generation, 2);
    assert.equal(protocol.chatId, newChatId);
    const invalidIds = [
      sendStructuredToRun(h, protocol, 'progress', 'OLD_SOURCE', { from: `orca_session_id:${oldChatId}` }),
      sendStructuredToRun(h, protocol, 'final', 'OLD_GENERATION', { overrides: { generation: 1, chatId: oldChatId } }),
    ];
    await waitForMessagesHandled(h, invalidIds);
    assert.equal(finalEvents(h, 'turn-2').length, 0);
    assert.equal(progressEvents(h).filter((event) => event.turnId === 'turn-2').length, 0);
    sendStructuredToRun(h, protocol, 'progress', 'GEN2_PROGRESS');
    sendStructuredToRun(h, protocol, 'final', 'GEN2_FINAL');
    const final = await h.next((event) => event.type === 'final' && event.turnId === 'turn-2');
    if (final.type !== 'final') return;
    assert.equal(final.content, 'GEN2_FINAL');
    const progress = progressEvents(h).filter((event) => event.turnId === 'turn-2');
    assert.equal(progress.length, 1);
    assert.ok(progress[0]?.content.includes('GEN2_PROGRESS'));
    assert.equal(finalEvents(h, 'turn-2').length, 1);
  } finally {
    await h.close();
  }
});
