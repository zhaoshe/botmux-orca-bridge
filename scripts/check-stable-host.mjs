// Offline contract check against an external, unmodified official host checkout.
// Only selected pure consumer code is evaluated; no host daemon or network is started.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import vm from 'node:vm';
import ts from 'typescript';

const host = resolve(process.argv[2] ?? '');
const HOST_COMMIT = '0c9ea8fec0d3a79d07b5dd0d8523b47d8b225b98';
const git = (args) => execFileSync('git', ['-C', host, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
assert.equal(git(['rev-parse', 'HEAD']), HOST_COMMIT, 'requires official v3.86.0 source');
assert.ok(git(['tag', '--points-at', 'HEAD']).split('\n').includes('v3.86.0'));

function source(path) {
  const text = readFileSync(join(host, path), 'utf8');
  assert.ok(text === execFileSync('git', ['-C', host, 'show', `HEAD:${path}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }),
    `host source differs from the official tag: ${path}`);
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}
function declarations(tree, names) {
  return names.map((name) => {
    const node = tree.statements.find((s) => s.name?.getText(tree) === name);
    assert.ok(node, `missing host function ${name}`);
    return node.getText(tree);
  }).join('\n');
}
function evaluate(code, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  } }).outputText, { exports, Buffer, Date, Map, Set, clearTimeout, isDeepStrictEqual, ...globals });
  return exports;
}
const parserTree = source('src/adapters/backend/remote-runner-protocol.ts');
// History/zlib helpers are not exercised by the progress/public-summary frames.
const parserCode = parserTree.statements.filter((s) => !ts.isImportDeclaration(s)).map((s) => s.getText(parserTree)).join('\n');
const parser = evaluate(parserCode);
const backendTree = source('src/adapters/backend/remote-runner-backend.ts');
const backendNode = backendTree.statements.find((s) => ts.isClassDeclaration(s) && s.name.text === 'RemoteRunnerBackend');
const methods = ['consumeStdout', 'handleEvent', 'acceptActiveTurn', 'acceptAcknowledgedTurn', 'applyState',
  'finishActiveTurn', 'deliveredFinalForActiveTurn', 'onTurnCot'];
const consumerCode = `export class Consumer { ${methods.map((name) => {
  const method = backendNode.members.find((m) => m.name?.getText(backendTree) === name);
  assert.ok(method, `missing host backend method ${name}`);
  return method.getText(backendTree);
}).join('\n')} }`;
const consumer = evaluate(declarations(backendTree, ['normalizeIncrementalTerminalNewlines']) + consumerCode, {
  ...parser, logger: { warn() {} }, MAX_DEFERRED_RECOVERED_EVENTS: 256,
});

const workerTree = source('src/worker.ts');
let workerCallback;
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(workerTree) === 'backend.onTurnCot') {
    const callback = node.arguments[0].arguments[0];
    assert.ok(ts.isArrowFunction(callback));
    workerCallback = callback.getText(workerTree);
  }
  ts.forEachChild(node, visit);
}
visit(workerTree);
assert.ok(workerCallback, 'missing stable worker public-summary IPC callback');
const cotTree = source('src/im/lark/cot-message.ts');
const cot = evaluate(declarations(cotTree, ['validMarkerTimestamp', 'nextEventTimestamp', 'ev', 'splitDeltaByUtf8Budget',
  'chunkedDeltaEvents', 'contentDeltaEvents', 'reasoningId', 'entryEvents', 'cotThinkingEnabled'])
  + '\nexport { entryEvents };', {
  COT_EVENT_CONTENT_MAX_BYTES: 3600, getBot: () => ({ config: { cotShowThinking: true } }),
  sanitizeLocalAddressText: (s) => s, localAddressContextForBot: () => ({}),
});
const poolTree = source('src/core/worker-pool.ts');
let daemonClause;
function findDaemonClause(node) {
  if (ts.isCaseClause(node) && node.expression.getText(poolTree) === "'thinking_update'") {
    daemonClause = node.getText(poolTree);
  }
  ts.forEachChild(node, findDaemonClause);
}
findDaemonClause(poolTree);
assert.ok(daemonClause, 'missing stable daemon public-display IPC consumer');

function hostConsumer(turnId, requestId, sessionId, attempt, capabilities) {
  const hostBackend = new consumer.Consumer();
  const data = [], ipc = [], native = [], finals = [];
  const nativeState = { turnId, sentCount: 0 };
  Object.assign(hostBackend, {
    stdoutBuffer: '', outputBuffer: '', providerCapabilities: new Set(capabilities), provider: 'orca',
    activeTurnAccepted: false, activeTurnId: turnId, activeTurnRequestId: requestId, activeTurnDispatchAttempt: attempt,
    activeTurnHostContext: {}, publicProcessEntries: [], deferredRecoveredEvents: [],
    pendingRequests: new Map([[requestId, { command: { type: 'turn' }, timer: undefined,
      accept: (e) => e.type === 'status' && e.status === 'busy', resolve() {} }]]),
    outboundOperations: new Map(), sessionToolOperations: new Map(), hostResultWrites: new Map(), outboundResultWrites: new Map(),
    dataCb: (text) => data.push(text), turnFinalCb: (text) => finals.push(text), wakeActiveTurnEdgeWaiters() {},
    failProtocol: (message) => { throw Error(message); },
  });
  const ds = { larkAppId: 'offline', session: { sessionId } };
  const daemon = evaluate(`export function consume(msg) { switch (msg.type) { ${daemonClause} } }`, {
    ds, ownsLifecycleMutation: () => true, replyCardModeFor: () => 'legacy',
    isCodexAppCliId: () => false, effectiveCliId: 'remote-runner', isBotTaskProgressEnabled: () => false,
    handleCotThinkingUpdate: (_ds, message) => {
      // Synthetic append transport models the native pump's sentCount cursor.
      for (let i = nativeState.sentCount; i < message.entries.length; i++) {
        native.push(...cot.entryEvents(ds, nativeState, message.entries[i], i));
      }
      nativeState.sentCount = message.entries.length;
    },
  });
  const wiring = evaluate(`export const callback = ${workerCallback};`, {
    backend: hostBackend, observedBackend: hostBackend, currentBotmuxTurnId: turnId,
    currentBotmuxDispatchAttempt: attempt, sessionId,
    send: (message) => {
      ipc.push(message);
      daemon.consume(message);
    },
  });
  hostBackend.onTurnCot(wiring.callback);
  return { hostBackend, data, ipc, native, finals,
    feed: (event) => hostBackend.consumeStdout(JSON.stringify(event) + '\n') };
}

const dir = mkdtempSync(join(tmpdir(), 'bridge-stable-contract-'));
const provider = resolve('bin/botmux-orca-provider'), fake = resolve('test/fixtures/fake-orca/orca.mjs');
const world = join(dir, 'world.json'), state = join(dir, 'state');
const captures = [];
async function launch(name, text) {
  const child = spawn(process.execPath, [provider], { env: {
    ...process.env, ORCA_BIN: fake, ORCA_BRIDGE_TARGET: 'bot-chat', ORCA_BRIDGE_BOT: 'test-bot',
    ORCA_BRIDGE_BOT_CHAT_MODE: 'coordinator', ORCA_BRIDGE_COORDINATOR_CHAT_TITLE: 'BotMuxBridge',
    ORCA_BRIDGE_COORDINATOR_ROOT: dir, ORCA_BRIDGE_STATE_DIR: state,
    ORCA_BRIDGE_POLL_MS: '50', ORCA_BRIDGE_WAIT_TIMEOUT_S: '1', ORCA_BRIDGE_MAX_TURN_WAIT_S: '10',
    FAKE_ORCA_WORLD: world, FAKE_ORCA_COORDINATOR_ITEM: '33333333-3333-4333-8333-333333333333',
    FAKE_ORCA_ITEM_MILESTONES: JSON.stringify([text]), FAKE_ORCA_TURN_REPLY_DELAY_MS: '3000',
    FAKE_ORCA_ITEM_LATE: '1',
  }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', stderr = '';
  const events = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const i = buffer.indexOf('\n'); if (i < 0) break;
      events.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((done) => child.on('exit', done));
  const wait = async (predicate) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const found = events.find(predicate); if (found) return found;
      if (child.exitCode !== null) throw Error(`provider exited: ${stderr}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw Error(`provider timeout: ${stderr}`);
  };
  const send = (command) => child.stdin.write(JSON.stringify({ protocol: 'botmux.remote-runner', version: 1, ...command }) + '\n');
  try {
    send({ type: 'hello', requestId: 'hello', sessionId: name, requiredCapabilities: ['turn'], optionalCapabilities: ['turn_cot'] });
    const hello = await wait((e) => e.type === 'hello');
    send({ type: 'start', requestId: 'start', sessionId: name, cwd: dir });
    await wait((e) => e.type === 'ready');
    const run = hostConsumer(name, name, name, 0, hello.capabilities);
    send({ type: 'turn', requestId: name, turnId: name, content: `Work for ${name}`, dispatchAttempt: 0 });
    return { child, events, wait, run, name, text, close: async () => { child.stdin.end(); await exited; } };
  } catch (error) {
    child.stdin.end();
    await exited;
    throw error;
  }
}
try {
  captures.push(await launch('topic-one', 'ONE_PUBLIC_MILESTONE'));
  captures.push(await launch('topic-two', 'TWO_PUBLIC_MILESTONE'));
  for (const capture of captures) {
    await capture.wait((e) => e.type === 'final');
    const frames = capture.events.filter((e) => ['status', 'progress', 'turn_cot', 'final'].includes(e.type));
    assert.ok(frames.some((frame) => frame.type === 'turn_cot' && frame.entries.some((entry) => entry.text?.includes(capture.text))),
      'bridge did not emit the public Item milestone before final');
    for (const frame of frames) capture.run.feed(frame);
    const displayed = capture.run.native.filter((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')
      .map((e) => JSON.parse(e.content).delta).join('\n');
    assert.ok(displayed.includes(capture.text));
    assert.equal(displayed.split(capture.text).length - 1, 1);
    assert.ok(!displayed.includes('LATE_ITEM_MILESTONE'));
    assert.ok(!displayed.includes(capture.name === 'topic-one' ? 'TWO_PUBLIC_MILESTONE' : 'ONE_PUBLIC_MILESTONE'));
    assert.ok(capture.run.ipc.every((m) => m.type === 'thinking_update' && m.turnId === capture.name
      && m.sessionId === capture.name && m.dispatchAttempt === 0
      && m.entries.every((e) => e.kind === 'thinking')));
    assert.equal(capture.run.finals.length, 1);
    // Negative control: the exact same progress frames do not generate visible IPC.
    const terminal = hostConsumer(capture.name, capture.name, capture.name, 0, ['turn_cot']);
    for (const frame of frames.filter((e) => e.type !== 'turn_cot')) terminal.feed(frame);
    assert.ok(terminal.data.join('').includes(capture.text));
    assert.equal(terminal.ipc.length, 0);
    const summary = frames.find((e) => e.type === 'turn_cot');
    const fenced = hostConsumer(capture.name, capture.name, capture.name, 0, ['turn_cot']);
    fenced.feed(frames.find((e) => e.type === 'status'));
    fenced.feed(summary);
    const count = fenced.ipc.length;
    fenced.feed(summary); // Identical snapshots do not append.
    fenced.feed({ ...summary, dispatchAttempt: 1 });
    fenced.feed({ ...summary, turnId: 'other-topic' });
    fenced.feed({ ...summary, entries: [
      { ...summary.entries[0], text: 'changed prior summary' },
      { kind: 'thinking', id: 'new-entry', text: 'new summary' },
    ] });
    assert.equal(fenced.ipc.length, count);
    const notNegotiated = hostConsumer(capture.name, capture.name, capture.name, 0, []);
    notNegotiated.feed(frames.find((e) => e.type === 'status'));
    notNegotiated.feed(summary);
    assert.equal(notNegotiated.ipc.length, 0);
    fenced.feed({ ...summary, entries: [{ kind: 'thinking', id: 'credential', text: 'token=not-public' }] });
    assert.equal(fenced.ipc.length, count);
    fenced.feed(frames.find((e) => e.type === 'final'));
    fenced.feed(summary);
    assert.equal(fenced.ipc.length, count);
  }
  console.log(JSON.stringify({ hostVersion: '3.86.0', hostCommit: HOST_COMMIT, sourceVerified: true,
    consumer: 'consumeStdout -> handleEvent -> onTurnCot -> worker IPC -> daemon thinking_update -> REASONING_MESSAGE_CONTENT',
    topics: 2, terminalOnlyNegativeControl: true, staleAndDuplicateFramesRejected: true,
    syntheticTransport: true, liveFeishuAcceptance: false }));
} finally {
  await Promise.all(captures.map((capture) => capture.close()));
}
