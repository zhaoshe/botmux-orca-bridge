#!/usr/bin/env node
// A deterministic stand-in for the public Orca CLI, used only by the tests.
// State lives in one JSON file so separate invocations share a world and every
// call is recorded for exactly-once assertions.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

const worldPath = process.env.FAKE_ORCA_WORLD;
if (!worldPath) {
  fail('fake_orca_misconfigured', 'FAKE_ORCA_WORLD is not set');
}

const args = process.argv.slice(2).filter((arg) => arg !== '--json');
const blockRole = process.env.FAKE_ORCA_BLOCK_ROLE;
const blockUntil = process.env.FAKE_ORCA_BLOCK_UNTIL_FILE;
const blockAbort = process.env.FAKE_ORCA_BLOCK_ABORT_FILE;
const blockCall = Number(process.env.FAKE_ORCA_BLOCK_CALL ?? '1');
if (blockRole && blockUntil && matchesBlockRole(args, blockRole)) {
  const counterPath = `${worldPath}.blockcount`;
  let blockCount = 0;
  try { blockCount = Number(readFileSync(counterPath, 'utf8')) || 0; } catch { /* first call */ }
  blockCount += 1;
  writeFileSync(counterPath, String(blockCount));
  if (blockCount === blockCall) {
    if (process.env.FAKE_ORCA_BLOCK_READY_FILE) {
      writeFileSync(process.env.FAKE_ORCA_BLOCK_READY_FILE, String(process.pid));
    }
    while (!existsSync(blockUntil)) {
      if (blockAbort && existsSync(blockAbort)) process.exit(1);
      sleepSync(10);
    }
  }
}
// The provider may run a turn and a cancel at the same time, so every
// invocation takes an exclusive lock around its read-modify-write.
const lockDir = `${worldPath}.lock`;
let lockHeld = false;
function acquireLock() {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(`${lockDir}/pid`, String(process.pid));
      lockHeld = true;
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const pid = Number(readFileSync(`${lockDir}/pid`, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (killError) {
            if (killError.code === 'ESRCH') stale = true;
          }
        } else {
          stale = Date.now() - statSync(lockDir).mtimeMs > 10_000;
        }
      } catch {
        try {
          stale = Date.now() - statSync(lockDir).mtimeMs > 10_000;
        } catch {
          stale = true;
        }
      }
      if (stale) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw error;
      sleepSync(5);
    }
  }
}

function releaseLock() {
  if (!lockHeld) return;
  rmSync(lockDir, { recursive: true, force: true });
  lockHeld = false;
}

function refreshWorld(world) {
  const fresh = loadWorld();
  for (const key of Object.keys(world)) delete world[key];
  Object.assign(world, fresh);
}

acquireLock();
process.on('exit', releaseLock);

const world = loadWorld();
world.calls.push({ args });
if (world.calls.length > 500) world.calls.splice(0, world.calls.length - 500);

try {
  const result = dispatch(args, world);
  saveWorld(world);
  if (result && result.__error) {
    process.stdout.write(`${JSON.stringify({ id: randomUUID(), ok: false, error: result.__error })}\n`);
    process.exit(1);
  }
  if (result && result.__lostReply) {
    process.stderr.write(result.__lostReply.flag
      ? `${result.__lostReply.message} re-issue with ${result.__lostReply.flag}\n`
      : `${result.__lostReply.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify({ id: randomUUID(), ok: true, result })}\n`);
} catch (error) {
  saveWorld(world);
  const code = error && typeof error === 'object' && 'code' in error ? error.code : 'fake_orca_error';
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(`${JSON.stringify({ id: randomUUID(), ok: false, error: { code, message } })}\n`);
  process.exit(1);
}

function loadWorld() {
  const empty = {
    repos: [],
    worktrees: [],
    agents: [],
    terminals: [],
    operations: {},
    receipts: {},
    calls: [],
    runs: [],
    botChats: [],
    orchestrationMessages: [],
    pendingBotReplies: [],
    pendingChatEntries: [],
    tasks: [],
    items: [],
    pendingItemEvents: [],
    nextItemEvent: 1,
    orchestrationRetries: {},
    lostReplyConsumed: {},
    roleCounts: { agentRead: 0, itemShow: 0, inbox: 0, check: 0 },
    itemShowCounts: {},
    itemShowReaderCounts: {},
    progressMailsByThread: {},
  };
  try {
    return { ...empty, ...JSON.parse(readFileSync(worldPath, 'utf8')) };
  } catch {
    return empty;
  }
}

function saveWorld(world) {
  // Atomic replace so a concurrent test reader never observes a truncated file.
  const tempPath = `${worldPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, JSON.stringify(world, null, 2));
  renameSync(tempPath, worldPath);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function lostReply(message, flag) {
  return { __lostReply: { message, flag } };
}

function normalizeChatId(value) {
  return value.replace(/^chat:/, '').replace(/^orca_session_id:/, '');
}

function normalizeRunId(value) {
  return value.replace(/^run:/, '');
}

function matchesBlockRole(args, role) {
  if (role === 'orchestration-send-new') {
    return args[0] === 'orchestration' && args[1] === 'send' && flag(args, '--chat') === 'new';
  }
  if (role === 'orchestration-send-handoff') {
    return args[0] === 'orchestration' && args[1] === 'send' && flag(args, '--type') === 'handoff';
  }
  if (role === 'run-create') return args[0] === 'orchestration' && args[1] === 'run-create';
  if (role === 'bot-chats') return args[0] === 'bot' && args[1] === 'chats';
  if (role === 'agent-read') return args[0] === 'agent' && args[1] === 'read';
  if (role === 'agent-show') return args[0] === 'agent' && args[1] === 'show';
  if (role === 'bot-item-show') return args[0] === 'bot' && args[1] === 'item' && args[2] === 'show';
  if (role === 'orchestration-task-list') return args[0] === 'orchestration' && args[1] === 'task-list';
  return false;
}

function gateReader(entry) {
  return {
    threadId: entry?.gateThreadId ?? entry?.message?.thread_id ?? '',
    runId: entry?.gateRunId ?? entry?.message?.run_id ?? '',
  };
}

/** A missing side is a legacy wildcard; two present identities must match. */
function readerMatches(expectedThreadId, expectedRunId, actualThreadId, actualRunId) {
  return (!expectedThreadId || !actualThreadId || expectedThreadId === actualThreadId)
    && (!expectedRunId || !actualRunId || expectedRunId === actualRunId);
}

function readerCountKey(uid, threadId, runId) {
  return `${uid}|${threadId || '*'}|${runId || '*'}`;
}

function readerCount(world, uid, threadId, runId) {
  const counts = world.itemShowReaderCounts ?? {};
  const keys = [
    readerCountKey(uid, threadId, runId),
    readerCountKey(uid, threadId, ''),
    readerCountKey(uid, '', runId),
    readerCountKey(uid, '', ''),
  ];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(counts, key)) return counts[key];
  }
  return 0;
}

function pushOrchestrationMessage(world, message) {
  message.sequence = world.orchestrationMessages.length + 1;
  world.orchestrationMessages.push(message);
  return message;
}

function materializeBotReplies(world, currentArgs) {
  const now = Date.now();
  world.materializeSeq = (world.materializeSeq ?? 0) + 1;
  const gen = world.materializeSeq;
  const pending = Array.isArray(world.pendingBotReplies) ? world.pendingBotReplies : [];
  const argsForRole = currentArgs ?? world.calls.at(-1)?.args ?? [];
  const isMainLoopCheck = argsForRole[0] === 'orchestration' && argsForRole[1] === 'check';
  const isInbox = argsForRole[0] === 'orchestration' && argsForRole[1] === 'inbox';
  const isPollRead = isMainLoopCheck || isInbox;
  const remaining = [];
  const ordered = [...pending].sort((left, right) => {
    const leftAt = left && typeof left === 'object' ? Number(left.deliverAt) : 0;
    const rightAt = right && typeof right === 'object' ? Number(right.deliverAt) : 0;
    return (Number.isFinite(leftAt) ? leftAt : 0) - (Number.isFinite(rightAt) ? rightAt : 0);
  });
  for (const entry of ordered) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.deliverAt > now) {
      remaining.push(entry);
      continue;
    }
    const worldGate = world.holdFinalUntilFile;
    const holdFinalFile = typeof worldGate === 'object' && worldGate
      ? worldGate.path
      : (worldGate ?? process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_FILE);
    const holdFinalBodyMatch = typeof worldGate === 'object' && worldGate
      ? worldGate.bodyIncludes
      : undefined;
    const matchesGateBody = !holdFinalBodyMatch
      || (typeof entry.message?.body === 'string' && entry.message.body.includes(holdFinalBodyMatch));
    if (holdFinalFile && entry.updateChat === true && matchesGateBody && !existsSync(holdFinalFile)) {
        remaining.push(entry);
        continue;
      }
    // Optional deterministic gate for tests that need the bridge to read the
    // Item and publish its progress before the final arrives. Release only
    // after one further CLI call (the fence inbox read) has happened.
    if (entry.holdUntilItemRead && (entry.itemReadCall === undefined || world.calls.length <= entry.itemReadCall + 1)) {
      remaining.push(entry);
      continue;
    }
    // Optional deterministic gate for polling-progress tests: hold the final
    // until the bridge has read the chat after all scheduled growth landed.
    if (entry.holdUntilProgressRead) {
      const pendingGrowth = (world.pendingChatEntries ?? []).some((pending) =>
        pending && pending.chatId === entry.holdUntilProgressRead);
      // Release only on the turn's main wait check: the poller's own final
      // check (an inbox read inside emit) must not see the final before the
      // progress event is published.
      if (pendingGrowth || entry.progressReadCall === undefined || !isMainLoopCheck
        || world.calls.length <= entry.progressReadCall) {
        remaining.push(entry);
        continue;
      }
    }
    // Optional deterministic gate for Item-progress tests: hold the final
    // until the bridge has read every pending Item event and then made one
    // further call (the fence inbox read happens before progress is emitted).
    if (entry.holdUntilItemEvents) {
      const gate = gateReader(entry);
      const pendingEvents = (world.pendingItemEvents ?? []).some((pending) =>
        pending && pending.uid === entry.holdUntilItemEvents && !pending.late
        && readerMatches(gate.threadId, gate.runId, pending.threadId, pending.runId));
      if (pendingEvents) {
        remaining.push(entry);
        continue;
      }
      if (entry.eventsDrainedCall === undefined || world.calls.length <= entry.eventsDrainedCall + 1) {
        remaining.push(entry);
        continue;
      }
    }
    // Optional gate for tests that need a fixed number of Item read attempts
    // (including a denied one) before the final arrives.
    if (entry.holdUntilItemReads) {
      const requiredReads = Number(entry.requiredItemReads ?? process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ_COUNT ?? 1);
      const gate = gateReader(entry);
      const itemShows = entry.itemReadUid
        ? (gate.threadId || gate.runId
          ? readerCount(world, entry.itemReadUid, gate.threadId, gate.runId)
          : (world.itemShowCounts?.[entry.itemReadUid] ?? 0))
        : (world.roleCounts?.itemShow ?? 0);
      // Role-correlated: only Item-show calls advance this counter, so unrelated
      // inbox/agent reads cannot consume the acknowledgement. Release on an
      // inbox/fence call after the required reads have completed.
      if (itemShows < requiredReads || !isInbox) {
        remaining.push(entry);
        continue;
      }
    }
    // Optional deterministic gate for coordinator-progress tests: hold the
    // final until every progress mail was delivered, the bridge read the inbox
    // after it, and made one further call (so the progress was emitted first).
    if (entry.holdUntilProgressMail) {
      const requiredProgress = Number(entry.requiredProgressMails
        ?? (parseStringArrayEnv('FAKE_ORCA_COORDINATOR_PROGRESS').length
          || parseStringArrayEnv('FAKE_ORCA_BOT_PROGRESS_TEXTS').length));
      const threadKey = entry.message?.thread_id ?? entry.message?.id ?? 'default';
      const deliveredProgress = world.progressMailsByThread?.[threadKey] ?? 0;
      if (deliveredProgress < requiredProgress) {
        remaining.push(entry);
        continue;
      }
      // Arm on the materialize generation that saw the last progress delivery;
      // release only on a later polling read (inbox/check), so the progress-only
      // inbox batch is observed and emitted before the final is delivered.
      if (entry.progressDeliveredGen === undefined) {
        entry.progressDeliveredGen = gen;
        remaining.push(entry);
        continue;
      }
      if (gen <= entry.progressDeliveredGen || !isPollRead) {
        remaining.push(entry);
        continue;
      }
    }
    pushOrchestrationMessage(world, entry.message);
    if (entry.isProgressMail) {
      world.progressMailsDelivered = (world.progressMailsDelivered ?? 0) + 1;
      const threadKey = entry.message.thread_id ?? entry.message.id ?? 'default';
      world.progressMailsByThread ??= {};
      world.progressMailsByThread[threadKey] = (world.progressMailsByThread[threadKey] ?? 0) + 1;
      for (const other of world.pendingBotReplies ?? []) {
        if (other && other.holdUntilProgressMail) {
          other.progressMailSeen = true;
          other.inboxAfterProgress = undefined;
        }
      }
    }
    if (entry.updateChat !== false) {
      const chat = world.botChats.find((candidate) => candidate.id === entry.chatId);
      if (chat) {
        chat.lastSaid = entry.message.body;
        chat.lastActivityAt = now;
        recordChatAssistantEntry(chat, entry.message.body);
      }
    }
  }
  world.pendingBotReplies = remaining;
}

function applyChatEntry(chat, entry, now) {
  if (!Array.isArray(chat.entries)) chat.entries = [];
  const { updatePreviousTool, ...next } = entry;
  if (updatePreviousTool) {
    const index = chat.entries.findLastIndex((candidate) => candidate.kind === 'tool' && candidate.name === next.name);
    if (index !== -1) chat.entries[index] = { ...chat.entries[index], ...next };
  } else {
    chat.entries.push(next);
  }
  chat.lastActivityAt = now;
}

function materializeChatEntries(world) {
  if (process.env.FAKE_ORCA_CHAT_GROWTH_ON_READ === '1') return;
  const now = Date.now();
  const pending = Array.isArray(world.pendingChatEntries) ? world.pendingChatEntries : [];
  const remaining = [];
  for (const entry of pending) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.deliverAt > now) {
      remaining.push(entry);
      continue;
    }
    const chat = world.botChats.find((candidate) => candidate.id === entry.chatId);
    if (chat) applyChatEntry(chat, entry.entry, now);
  }
  world.pendingChatEntries = remaining;
}

function materializePending(world, currentArgs) {
  materializeChatEntries(world);
  materializeBotReplies(world, currentArgs);
  if (process.env.FAKE_ORCA_ITEM_EVENTS_ON_READ === '1') return;
  const remaining = [];
  for (const pending of [...world.pendingItemEvents].sort((a, b) => a.deliverAt - b.deliverAt)) {
    if (pending.deliverAt > Date.now()) {
      remaining.push(pending);
      continue;
    }
    const item = world.items.find((i) => i.uid === pending.uid);
    if (item) {
      pending.event.id = `e${world.nextItemEvent++}`;
      item.events.push(pending.event);
      if (pending.event.kind === 'status') item.status = pending.event.data.to;
    }
  }
  world.pendingItemEvents = remaining;
}

function parseChatGrowth() {
  const configured = process.env.FAKE_ORCA_CHAT_GROWTH;
  if (!configured) return [];
  try {
    const parsed = JSON.parse(configured);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseStringArrayEnv(name) {
  const configured = process.env[name];
  if (!configured) return [];
  try {
    const parsed = JSON.parse(configured);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseBotChatProtocol(body, tag = 'botmux_bridge_protocol') {
  if (typeof body !== 'string') return undefined;
  const open = body.indexOf(`<${tag}`);
  if (open === -1) return undefined;
  const openEnd = body.indexOf('>', open);
  const close = body.indexOf(`</${tag}>`, openEnd + 1);
  if (openEnd === -1 || close === -1) return undefined;
  const block = body.slice(openEnd + 1, close);
  const line = block.split('\n').map((candidate) => candidate.trim()).find((candidate) => candidate.startsWith('{'));
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (typeof parsed.runId !== 'string' || typeof parsed.chatId !== 'string'
      || typeof parsed.turnId !== 'string' || typeof parsed.requestTag !== 'string'
      || !Number.isSafeInteger(parsed.generation)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function recordChatAssistantEntry(chat, text) {
  if (!Array.isArray(chat.entries)) chat.entries = [];
  chat.entries.push({ kind: 'message', role: 'assistant', text });
}

function recordSourceScopedQuestionEntry(chat, message) {
  if (!Array.isArray(chat.entries)) chat.entries = [];
  const payload = message.payload === null ? null : (message.payload ?? {});
  const text = [
    `${'\u2500'.repeat(4)} From: RUN:${String(message.run_id).toUpperCase()} (run:${message.run_id}) (question) ${'\u2500'.repeat(4)}`,
    `Subject: ${message.subject}`,
    message.body,
    `[Payload: ${JSON.stringify(payload)}]`,
    `[Reply: orca orchestration reply --id ${message.id} --from orca_session_id:${chat.id} --body '...']`,
    '\u2500'.repeat(60),
    '',
    '[Agent mail. Status never wakes: put where your work stands on your item (bot) or task (worker), and read theirs there.]',
  ].join('\n');
  chat.entries.push({ kind: 'message', role: 'user', text });
}

function makeEndedWithoutAnswerNotice(chat, message, botName) {
  return {
    id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    type: 'status',
    from: `orca_session_id:${chat.id}`,
    to: `run:${message.run_id}`,
    subject: `Re: ${message.subject}`,
    body: `${botName} ended its turn without answering your question, so do it yourself or tell your owner that ${botName} couldn't take it.`,
    handled: false,
    payload: null,
    run_id: message.run_id,
    thread_id: message.id,
    created_at: new Date().toISOString(),
    sequence: 0,
  };
}

function botChatState(chat) {
  return process.env.FAKE_ORCA_BOT_CHAT_STATE ?? chat.state ?? 'done';
}

function parseHandoffEnvelope(body) {
  if (typeof body !== 'string') return undefined;
  const open = body.indexOf('<botmux_source_handoff');
  if (open === -1) return undefined;
  const openEnd = body.indexOf('>', open);
  const close = body.indexOf('</botmux_source_handoff>', openEnd + 1);
  if (openEnd === -1 || close === -1) return undefined;
  const block = body.slice(openEnd + 1, close);
  const line = block.split('\n').map((candidate) => candidate.trim()).find((candidate) => candidate.startsWith('{'));
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (typeof parsed.runId !== 'string' || typeof parsed.questionId !== 'string'
      || typeof parsed.turnId !== 'string' || typeof parsed.requestTag !== 'string'
      || !Number.isSafeInteger(parsed.generation)
      || typeof parsed.itemUid !== 'string' || typeof parsed.botId !== 'string') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function chatEntriesForRead(chat) {
  const configured = process.env.FAKE_ORCA_CHAT_ENTRIES;
  let entries = Array.isArray(chat.entries) ? chat.entries : [];
  if (configured) {
    try {
      const parsed = JSON.parse(configured);
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      // Fall through to the entries recorded by the fake world.
    }
  }
  const extra = process.env.FAKE_ORCA_EXTRA_CHAT_ENTRIES;
  if (extra) {
    try {
      const parsed = JSON.parse(extra);
      if (Array.isArray(parsed)) entries = [...entries, ...parsed];
    } catch {
      // Ignore malformed extra test entries; the normal transcript remains.
    }
  }
  return entries;
}

function shouldLoseReply(world, kinds) {
  const configured = process.env.FAKE_ORCA_LOST_REPLY;
  if (!configured || !kinds.includes(configured)) return false;
  if (process.env.FAKE_ORCA_LOST_REPLY_ONCE === '1') {
    if (world.lostReplyConsumed?.[configured]) return false;
    world.lostReplyConsumed = { ...(world.lostReplyConsumed ?? {}), [configured]: true };
  }
  return true;
}

function publicCheckMail(message) {
  return {
    id: message.id,
    type: message.type,
    from: message.from,
    subject: message.subject,
    body: message.body,
    payload: message.payload,
    thread_id: message.thread_id ?? null,
    created_at: message.created_at,
  };
}

function publicInboxMail(message, full) {
  if (!full) {
    const { botAnswer, ...payload } = message.payload ?? {};
    return {
      id: message.id,
      type: message.type,
      from: message.from,
      to: message.to,
      subject: message.subject,
      handled: message.handled === true,
      body: message.body,
      payload,
    };
  }
  return {
    id: message.id,
    run_id: message.run_id,
    delivery_contract: 'current_delivery',
    from_handle: message.from,
    to_handle: message.to,
    subject: message.subject,
    body: message.body,
    type: message.type,
    priority: 'normal',
    thread_id: message.thread_id ?? null,
    payload: message.payload === null ? null : JSON.stringify(message.payload ?? {}),
    read: message.handled === true ? 1 : 0,
    sequence: message.sequence ?? 0,
    created_at: message.created_at,
    delivered_at: null,
    sender_pane_key: null,
  };
}

function flag(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function has(args, name) {
  return args.includes(name);
}

function positional(args, flags) {
  return args.filter((arg, index) => !arg.startsWith('--') && !flags.includes(args[index - 1] ?? ''));
}

function dispatch(args, world) {
  const [group, action, ...rest] = args;
  materializePending(world, args);
  if (group === 'orchestration' && action === 'run-create') {
    const retryRequest = flag(args, '--retry-request');
    if (retryRequest) {
      const replay = world.orchestrationRetries[retryRequest];
      if (!replay) fail('request_not_found', `no orchestration request ${retryRequest}`);
      return replay;
    }
    const objective = flag(args, '--objective');
    if (!objective) fail('invalid_argument', 'missing --objective');
    const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const result = { runId, objective };
    world.runs.push({ id: runId, objective });
    const requestId = `runreq-${randomUUID()}`;
    world.orchestrationRetries[requestId] = result;
    if (shouldLoseReply(world, ['run-create'])) {
      return lostReply('transport failure after Run create', process.env.FAKE_ORCA_LOST_REPLY_SILENT ? '' : `--retry-request ${requestId}`);
    }
    return result;
  }
  if (group === 'orchestration' && action === 'send') {
    const retryRequest = flag(args, '--retry-request');
    if (retryRequest) {
      const replay = world.orchestrationRetries[retryRequest];
      if (!replay) fail('request_not_found', `no orchestration request ${retryRequest}`);
      return replay;
    }
    const to = flag(args, '--to') ?? '';
    if (to.startsWith('run:')) {
      const runId = normalizeRunId(to);
      if (!world.runs.some((run) => run.id === runId)) fail('run_not_found', `no Run ${runId}`);
      const from = flag(args, '--from') ?? 'term_fake';
      const type = flag(args, '--type') ?? 'status';
      const subject = flag(args, '--subject') ?? '';
      let body = flag(args, '--body') ?? '';
      const bodyFile = flag(args, '--body-file');
      if (bodyFile !== undefined) {
        body = bodyFile === '-' ? readFileSync(0, 'utf8') : readFileSync(bodyFile, 'utf8');
      }
      const payloadRaw = flag(args, '--payload');
      let payload;
      if (payloadRaw !== undefined) {
        try {
          payload = JSON.parse(payloadRaw);
        } catch {
          fail('invalid_argument', 'invalid --payload JSON');
        }
      }
      const threadId = flag(args, '--thread-id') ?? null;
      const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const message = {
        id: messageId,
        type,
        from,
        to: `run:${runId}`,
        subject,
        body,
        handled: false,
        ...(payload !== undefined ? { payload } : {}),
        run_id: runId,
        thread_id: threadId,
        created_at: new Date().toISOString(),
        sequence: 0,
      };
      pushOrchestrationMessage(world, message);
      const requestId = `send-${randomUUID()}`;
      const result = { messageId, next: 'sent to Run' };
      world.orchestrationRetries[requestId] = result;
      return result;
    }
    const botName = to.startsWith('bot:') ? to.slice(4) : '';
    if (!botName) fail('invalid_argument', 'send to a bot requires --to bot:<name>');
    const chatArg = flag(args, '--chat');
    if (!chatArg) fail('invalid_argument', 'send to a bot requires --chat <id|new>');
    const runId = normalizeRunId(flag(args, '--run') ?? '');
    if (!world.runs.some((run) => run.id === runId)) fail('run_not_found', `no Run ${runId}`);
    const subject = flag(args, '--subject') ?? '';
    const body = flag(args, '--body') ?? '';
    const from = flag(args, '--from') ?? 'term_fake';
    const type = flag(args, '--type') ?? 'question';
    let chat;
    if (chatArg === 'new') {
      chat = {
        bot: botName,
        id: process.env.FAKE_ORCA_NEW_CHAT_ID ?? randomUUID(),
        title: process.env.FAKE_ORCA_NEW_CHAT_TITLE ?? `your owner's agent: ${subject}`,
        lastActivityAt: Date.now(),
        lastAsked: `From: ${from} (${type}) Subject: ${subject} ${body}`,
        lastSaid: null,
        home: false,
        self: false,
        closed: false,
        entries: [],
      };
      world.botChats.push(chat);
    } else {
      const wanted = normalizeChatId(chatArg);
      chat = world.botChats.find((candidate) => candidate.bot === botName && normalizeChatId(candidate.id) === wanted);
      if (!chat) fail('bot_chat_not_found', `no bot chat ${chatArg}`);
      if (chat.closed === true) fail('bot_chat_closed', `bot chat ${chatArg} is closed`);
      chat.lastActivityAt = Date.now();
      chat.lastAsked = `From: ${from} (${type}) Subject: ${subject} ${body}`;
    }
    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    if (type === 'handoff' && process.env.FAKE_ORCA_HANDOFF_REFUSED === '1') {
      fail('handoff_refused', 'handoff was refused by the owning chat');
    }
    if (type === 'handoff' && process.env.FAKE_ORCA_HANDOFF_LOST_UNDELIVERED === '1') {
      return lostReply('transport failure before accept', '');
    }
    const question = {
      id: messageId,
      type,
      from,
      to: `orca_session_id:${chat.id}`,
      subject,
      body,
      handled: true,
      payload: {
        botRequest: {
          from: "your owner's agent",
          for: 'your owner',
          kind: 'question: answer it; the job stays theirs',
          answer: `orca orchestration reply --id ${messageId} --body '<your answer>'`,
        },
      },
      run_id: runId,
      thread_id: null,
      created_at: new Date().toISOString(),
      sequence: 0,
    };
    pushOrchestrationMessage(world, question);
    const sourceScopedQuestion = type === 'question'
      && typeof body === 'string'
      && body.startsWith('[bridge source-scoped coordinator;');
    if (sourceScopedQuestion) recordSourceScopedQuestionEntry(chat, question);
    const handoffDelay = type === 'handoff' ? process.env.FAKE_ORCA_HANDOFF_REPLY_DELAY_MS : undefined;
    const delay = Number(chatArg === 'new'
      ? (process.env.FAKE_ORCA_BOT_REPLY_DELAY_MS ?? 0)
      : (handoffDelay ?? process.env.FAKE_ORCA_TURN_REPLY_DELAY_MS ?? process.env.FAKE_ORCA_BOT_REPLY_DELAY_MS ?? 0));
    const handoff = chatArg === 'new' ? undefined : parseHandoffEnvelope(body);
    const replyBody = (type === 'handoff' ? process.env.FAKE_ORCA_HANDOFF_REPLY_TEXT : undefined)
      ?? (chatArg !== 'new' ? process.env.FAKE_ORCA_TURN_REPLY_TEXT : undefined)
      ?? (chatArg !== 'new' && process.env.FAKE_ORCA_TURN_REPLY_FILE
        ? readFileSync(process.env.FAKE_ORCA_TURN_REPLY_FILE, 'utf8') : undefined)
      ?? process.env.FAKE_ORCA_BOT_REPLY_TEXT
      ?? (process.env.FAKE_ORCA_BOT_REPLY_ECHO === '1' ? `Echo: ${body}` : 'pong');
    const coordinator = chatArg === 'new' ? undefined : parseBotChatProtocol(body, 'botmux_coordinator_progress');
    const protocol = chatArg === 'new' || coordinator ? undefined : parseBotChatProtocol(body);
    const structured = !!protocol && process.env.FAKE_ORCA_BOT_REPLY_PROTOCOL !== 'legacy';
    const sentAt = Date.now();
    const makeLegacyReply = (text) => ({
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type: 'status',
      from: `orca_session_id:${chat.id}`,
      to: from,
      subject: `Re: ${subject}`,
      body: text,
      handled: false,
      payload: {
        requestId: messageId,
        botAnswer: { from: botName, answers: 'your question', next: '...' },
      },
      run_id: runId,
      thread_id: messageId,
      created_at: new Date().toISOString(),
      sequence: 0,
    });
    const makeStructured = (kind, text) => ({
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type: 'status',
      from: `orca_session_id:${chat.id}`,
      to: `run:${runId}`,
      subject: `botmux bridge ${kind}`,
      body: text,
      handled: false,
      payload: {
        schema: 'botmux-orca-bridge.bot-chat.v1',
        kind,
        turnId: protocol.turnId,
        requestTag: protocol.requestTag,
        generation: protocol.generation,
        chatId: protocol.chatId,
      },
      run_id: runId,
      thread_id: messageId,
      created_at: new Date().toISOString(),
      sequence: 0,
    });
    const scheduleMessage = (message, updateChat, deliverAt, holdUntilItemRead, holdUntilProgressRead,
      holdUntilItemEvents, isProgressMail, holdUntilProgressMail, holdUntilItemReads) => {
      const requiredProgressMails = holdUntilProgressMail
        ? (parseStringArrayEnv('FAKE_ORCA_COORDINATOR_PROGRESS').length
          || parseStringArrayEnv('FAKE_ORCA_BOT_PROGRESS_TEXTS').length)
        : undefined;
      const requiredItemReads = holdUntilItemReads
        ? Number(process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ_COUNT ?? 1)
        : undefined;
      const itemReadUid = holdUntilItemReads ? process.env.FAKE_ORCA_COORDINATOR_ITEM : undefined;
      const itemGate = holdUntilItemRead || holdUntilItemEvents || holdUntilItemReads;
      if (deliverAt <= Date.now() && !holdUntilItemRead && !holdUntilProgressRead && !holdUntilItemEvents
        && !holdUntilProgressMail && !holdUntilItemReads) {
        pushOrchestrationMessage(world, message);
        if (updateChat) {
          chat.lastSaid = message.body;
          chat.lastActivityAt = Date.now();
          recordChatAssistantEntry(chat, message.body);
        }
      } else {
        world.pendingBotReplies.push({ chatId: chat.id, message, deliverAt, updateChat,
          ...(holdUntilItemRead ? { holdUntilItemRead } : {}),
          ...(holdUntilProgressRead ? { holdUntilProgressRead } : {}),
          ...(holdUntilItemEvents ? { holdUntilItemEvents } : {}),
          ...(itemGate ? {
            gateThreadId: handoff?.questionId ?? message.thread_id,
            gateRunId: handoff?.runId ?? runId,
          } : {}),
          ...(isProgressMail ? { isProgressMail: true } : {}),
          ...(holdUntilProgressMail ? { holdUntilProgressMail: true } : {}),
          ...(requiredProgressMails ? { requiredProgressMails } : {}),
          ...(holdUntilItemReads ? { holdUntilItemReads: true } : {}),
          ...(requiredItemReads ? { requiredItemReads } : {}),
          ...(itemReadUid ? { itemReadUid } : {}),
        });
      }
    };
    const scheduleChatGrowth = () => {
      if (chatArg === 'new' || delay <= 0) return;
      const growth = parseChatGrowth();
      growth.forEach((entry, index) => {
        world.pendingChatEntries.push({
          chatId: chat.id,
          entry,
          deliverAt: sentAt + Math.round((delay * (index + 1)) / (growth.length + 1)),
        });
      });
    };
    if (handoff) {
      const texts = parseStringArrayEnv('FAKE_ORCA_HANDOFF_MILESTONES');
      texts.forEach((text, index) => {
        const fields = { runId: handoff.runId, questionId: handoff.questionId, turnId: handoff.turnId,
          generation: handoff.generation, requestTag: handoff.requestTag, botId: handoff.botId,
          itemUid: handoff.itemUid, text };
        world.pendingItemEvents.push({ uid: handoff.itemUid,
          threadId: handoff.questionId ?? messageId, runId: handoff.runId,
          event: { kind: 'commented', actor: { kind: 'bot', botId: handoff.botId, chatId: chat.id },
            data: { text: `BOTMUX_ITEM_MILESTONE_V1 ${JSON.stringify(fields)}` } },
          deliverAt: sentAt + Math.round(delay * (index + 1) / (texts.length + 1)) });
      });
    }
    if (coordinator) {
      const itemUid = process.env.FAKE_ORCA_COORDINATOR_ITEM;
      if (itemUid) {
        const botId = '44444444-4444-4444-8444-444444444444';
        let item = world.items.find((i) => i.uid === itemUid);
        if (!item) {
          let itemLinks = [];
          if (process.env.FAKE_ORCA_COORDINATOR_ITEM_LINKS) {
            try {
              const parsed = JSON.parse(process.env.FAKE_ORCA_COORDINATOR_ITEM_LINKS);
              if (Array.isArray(parsed)) itemLinks = parsed;
            } catch {
              itemLinks = [];
            }
          }
          item = { uid: itemUid, number: world.items.length + 1,
            owner: { botId, name: process.env.FAKE_ORCA_COORDINATOR_ITEM_OWNER_NAME_NULL === '1' ? null : botName },
            title: process.env.FAKE_ORCA_ITEM_TITLE ?? 'Public deliverable',
            status: process.env.FAKE_ORCA_COORDINATOR_ITEM_INITIAL_STATUS ?? 'in_progress',
            chat: { id: process.env.FAKE_ORCA_COORDINATOR_ITEM_CHAT ?? '55555555-5555-4555-8555-555555555555' },
            ...(process.env.FAKE_ORCA_COORDINATOR_ITEM_NO_LINKS_FIELD === '1' ? {} : { links: itemLinks }),
            events: [
              { id: `e${world.nextItemEvent++}`, kind: 'made', data: {} },
              { id: `e${world.nextItemEvent++}`, kind: 'commented', data: { text: 'PRIVATE_OLD_ANALYSIS' } },
            ] };
          world.items.push(item);
        }
        // Deterministic native-first fixture: push milestones for this exact
        // request identity into the Item BEFORE the bind is scheduled, so the
        // bind's afterEventId lands on/after an already-recorded pass.
        const prebindOnce = process.env.FAKE_ORCA_ITEM_PREBIND_ONCE === '1' && world.prebindDone === true;
        if (!prebindOnce) world.prebindDone = true;
        for (const text of prebindOnce ? [] : parseStringArrayEnv('FAKE_ORCA_ITEM_PREBIND_MILESTONES')) {
          const fields = { runId, questionId: messageId, turnId: coordinator.turnId,
            generation: coordinator.generation, requestTag: coordinator.requestTag, botId, itemUid, text };
          if (process.env.FAKE_ORCA_ITEM_PREBIND_OVERRIDE) {
            Object.assign(fields, JSON.parse(process.env.FAKE_ORCA_ITEM_PREBIND_OVERRIDE));
          }
          const actor = { kind: 'bot', botId, chatId: item.chat.id };
          if (process.env.FAKE_ORCA_ITEM_PREBIND_ACTOR) {
            Object.assign(actor, JSON.parse(process.env.FAKE_ORCA_ITEM_PREBIND_ACTOR));
          }
          item.events.push({ id: `e${world.nextItemEvent++}`, kind: 'commented', actor,
            data: { text: `BOTMUX_ITEM_MILESTONE_V1 ${JSON.stringify(fields)}` } });
        }
        // Raw bound-bot comments for malformed/truncated candidate envelopes.
        for (const raw of prebindOnce ? [] : parseStringArrayEnv('FAKE_ORCA_ITEM_PREBIND_RAW')) {
          const actor = { kind: 'bot', botId, chatId: item.chat.id };
          if (process.env.FAKE_ORCA_ITEM_PREBIND_ACTOR) {
            Object.assign(actor, JSON.parse(process.env.FAKE_ORCA_ITEM_PREBIND_ACTOR));
          }
          const text = raw
            .replaceAll('__QUESTION_ID__', messageId)
            .replaceAll('__TURN_ID__', coordinator.turnId)
            .replaceAll('__REQUEST_TAG__', coordinator.requestTag)
            .replaceAll('__RUN_ID__', runId)
            .replaceAll('__ITEM_UID__', itemUid)
            .replaceAll('__BOT_ID__', botId);
          item.events.push({ id: `e${world.nextItemEvent++}`, kind: 'commented', actor, data: { text } });
        }
        const latestEvent = item.events.at(-1)?.id ?? 'e1';
        const binding = {
          ...makeLegacyReply('Item selected'), subject: 'botmux coordinator item',
          payload: { schema: 'botmux-orca-bridge.coordinator-item.v1', kind: 'bind', ...coordinator,
            questionId: messageId, botName, botId, itemUid,
            afterEventId: process.env.FAKE_ORCA_ITEM_BAD_CURSOR === '1' ? 'e999999' : latestEvent },
        };
        if (process.env.FAKE_ORCA_ITEM_BIND_OVERRIDE) {
          Object.assign(binding.payload, JSON.parse(process.env.FAKE_ORCA_ITEM_BIND_OVERRIDE));
        }
        scheduleMessage(binding, false, sentAt);
        const texts = parseStringArrayEnv('FAKE_ORCA_ITEM_MILESTONES');
        texts.forEach((text, i) => {
          const fields = { runId, questionId: messageId, turnId: coordinator.turnId, generation: coordinator.generation,
            requestTag: coordinator.requestTag, botId, itemUid, text };
          if (process.env.FAKE_ORCA_ITEM_MILESTONE_OVERRIDE) {
            Object.assign(fields, JSON.parse(process.env.FAKE_ORCA_ITEM_MILESTONE_OVERRIDE));
          }
          world.pendingItemEvents.push({ uid: itemUid,
            threadId: messageId, runId,
            event: { kind: 'commented',
              actor: { kind: 'bot', botId, chatId: item.chat.id },
              data: { text: `BOTMUX_ITEM_MILESTONE_V1 ${JSON.stringify(fields)}` } },
            deliverAt: sentAt + Math.round(delay * (i + 1) / (texts.length + 1)) });
        });
        if (process.env.FAKE_ORCA_ITEM_STATUS) {
          world.pendingItemEvents.push({ uid: itemUid,
            threadId: messageId, runId,
            event: { kind: 'status', data: { to: process.env.FAKE_ORCA_ITEM_STATUS } },
            deliverAt: sentAt + Math.round(delay / 2) });
        }
        if (process.env.FAKE_ORCA_ITEM_LATE === '1') {
          world.pendingItemEvents.push({ uid: itemUid, threadId: messageId, runId, deliverAt: sentAt + delay, late: true,
            event: { kind: 'commented', actor: { kind: 'bot', botId },
              data: { text: 'BOTMUX_ITEM_MILESTONE_V1 ' + JSON.stringify({ runId, questionId: messageId,
                turnId: coordinator.turnId, generation: coordinator.generation, requestTag: coordinator.requestTag,
                botId, itemUid, text: 'LATE_ITEM_MILESTONE' }) } } });
        }
      }
      const makeProgress = (text) => {
        const mail = makeLegacyReply(text);
        mail.subject = 'botmux coordinator progress';
        mail.payload = {
          schema: 'botmux-orca-bridge.coordinator-progress.v1', kind: 'progress',
          chatId: coordinator.chatId, turnId: coordinator.turnId, generation: coordinator.generation,
          requestTag: coordinator.requestTag,
        };
        return mail;
      };
      const updates = parseStringArrayEnv('FAKE_ORCA_COORDINATOR_PROGRESS');
      for (const [i, text] of updates.entries()) {
        scheduleMessage(makeProgress(text), false, sentAt + Math.round(delay * (i + 1) / (updates.length + 1)),
          undefined, undefined, undefined, true);
      }
      const nativeNoReply = process.env.FAKE_ORCA_NATIVE_NO_REPLY === '1' && sourceScopedQuestion;
      if (nativeNoReply) {
        const nativeText = process.env.FAKE_ORCA_NATIVE_NO_REPLY_TEXT ?? 'NO_REPLY';
        world.pendingChatEntries.push({
          chatId: chat.id,
          entry: { kind: 'message', role: 'assistant', text: nativeText },
          deliverAt: sentAt + delay,
        });
        scheduleMessage(makeEndedWithoutAnswerNotice(chat, question, botName), false, sentAt + delay);
        scheduleChatGrowth();
      } else {
        if (process.env.FAKE_ORCA_EARLY_ENDED_NOTICE === '1') {
          pushOrchestrationMessage(world, {
            ...makeLegacyReply('ended its turn without answering your question'), payload: { requestId: messageId },
          });
        }
        scheduleMessage(makeLegacyReply(replyBody), true, sentAt + delay,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ === '1' && process.env.FAKE_ORCA_COORDINATOR_ITEM
            ? process.env.FAKE_ORCA_COORDINATOR_ITEM : undefined, undefined,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS === '1' && process.env.FAKE_ORCA_COORDINATOR_ITEM
            ? process.env.FAKE_ORCA_COORDINATOR_ITEM : undefined, undefined,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_MAIL === '1' && updates.length > 0,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ_COUNT === '1' || process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ_COUNT === '2');
        const late = process.env.FAKE_ORCA_LATE_COORDINATOR_PROGRESS;
        if (late) {
          const lateAt = sentAt + delay + (late === 'same-batch' ? 0 : 100);
          scheduleMessage(makeProgress('LATE_PROGRESS'), false, lateAt);
          scheduleMessage(makeLegacyReply(replyBody), false, lateAt);
        }
        scheduleChatGrowth();
      }
    } else if (structured) {
      const beforeFinal = [];
      const legacyProgressText = process.env.FAKE_ORCA_BOT_LEGACY_PROGRESS_TEXT;
      if (legacyProgressText) beforeFinal.push({ message: makeLegacyReply(legacyProgressText), updateChat: false, progress: true });
      for (const text of parseStringArrayEnv('FAKE_ORCA_BOT_PROGRESS_TEXTS')) {
        beforeFinal.push({ message: makeStructured('progress', text), updateChat: false, progress: true });
      }
      const finalMessage = makeStructured('final', replyBody);
      const lateProgressText = process.env.FAKE_ORCA_BOT_LATE_PROGRESS_TEXT;
      const lateMessage = lateProgressText ? makeStructured('progress', lateProgressText) : undefined;
      if (delay > 0) {
        beforeFinal.forEach((item, index) => {
          scheduleMessage(item.message, item.updateChat, sentAt + Math.round((delay * (index + 1)) / (beforeFinal.length + 1)),
            undefined, undefined, undefined, item.progress === true);
        });
        scheduleMessage(finalMessage, true, sentAt + delay, undefined,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_READ === '1' ? chat.id : undefined, undefined, undefined,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_MAIL === '1' && beforeFinal.length > 0);
        if (lateMessage) scheduleMessage(lateMessage, false, sentAt + delay + 100);
      } else {
        beforeFinal.forEach((item) => scheduleMessage(item.message, item.updateChat, sentAt, undefined, undefined, undefined, item.progress === true));
        scheduleMessage(finalMessage, true, sentAt, undefined,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_READ === '1' ? chat.id : undefined, undefined, undefined,
          process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_MAIL === '1' && beforeFinal.length > 0);
        if (lateMessage) scheduleMessage(lateMessage, false, sentAt);
      }
      scheduleChatGrowth();
    } else {
      const legacyProgressText = process.env.FAKE_ORCA_BOT_LEGACY_PROGRESS_TEXT;
      if (legacyProgressText) {
        scheduleMessage(makeLegacyReply(legacyProgressText), false, sentAt + (delay > 0 ? Math.round(delay / 2) : 0));
      }
      const reply = makeLegacyReply(replyBody);
      if (process.env.FAKE_ORCA_EARLY_ENDED_NOTICE === '1') {
        pushOrchestrationMessage(world, {
          ...makeLegacyReply('ended its turn without answering your question'), payload: { requestId: messageId },
        });
      }
      scheduleMessage(reply, true, sentAt + Math.max(0, delay), undefined,
        process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_PROGRESS_READ === '1' ? chat.id : undefined,
        process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_EVENTS === '1' && handoff?.itemUid ? handoff.itemUid : undefined);
      scheduleChatGrowth();
    }
    const requestId = `send-${randomUUID()}`;
    const result = { messageId, next: 'the bot answers by mail in the Run inbox' };
    world.orchestrationRetries[requestId] = result;
    const lostKind = chatArg === 'new' ? 'orchestration-send-new'
      : (type === 'handoff' ? 'orchestration-send-handoff' : 'orchestration-send-existing');
    if (shouldLoseReply(world, ['orchestration-send', lostKind])) {
      return lostReply('transport failure after accept', process.env.FAKE_ORCA_LOST_REPLY_SILENT ? '' : `--retry-request ${requestId}`);
    }
    return result;
  }
  if (group === 'orchestration' && action === 'reply') {
    const id = flag(args, '--id');
    if (!id) fail('invalid_argument', 'reply requires --id');
    const question = world.orchestrationMessages.find((message) => message.id === id);
    if (!question) fail('not_found', `no message ${id}`);
    let body = flag(args, '--body') ?? '';
    const bodyFile = flag(args, '--body-file');
    if (bodyFile !== undefined) {
      body = bodyFile === '-' ? readFileSync(0, 'utf8') : readFileSync(bodyFile, 'utf8');
    }
    const from = flag(args, '--from') ?? 'term_fake';
    const runId = question.run_id;
    if (!runId) fail('run_not_found', `no Run for message ${id}`);
    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const reply = {
      id: messageId,
      type: 'status',
      from,
      to: `run:${runId}`,
      subject: `Re: ${question.subject}`,
      body,
      handled: false,
      payload: { requestId: id, botAnswer: { from: 'bot', answers: 'your question', next: '...' } },
      run_id: runId,
      thread_id: id,
      created_at: new Date().toISOString(),
      sequence: 0,
    };
    pushOrchestrationMessage(world, reply);
    const requestId = `reply-${randomUUID()}`;
    const result = { messageId, next: 'reply recorded' };
    world.orchestrationRetries[requestId] = result;
    return result;
  }
  if (group === 'orchestration' && action === 'check') {
    const runId = normalizeRunId(flag(args, '--run') ?? '');
    if (!world.runs.some((run) => run.id === runId)) fail('run_not_found', `no Run ${runId}`);
    const wait = has(args, '--wait');
    const peek = has(args, '--peek');
    const all = has(args, '--all');
    const timeoutMs = Number(flag(args, '--timeout-ms') ?? 120_000);
    const read = () => {
      if (all) return [...world.orchestrationMessages].filter((message) => message.run_id === runId).reverse();
      return world.orchestrationMessages.filter((message) => message.run_id === runId && message.to === `run:${runId}` && !message.handled);
    };
    if (!wait) {
      const messages = read();
      if (!peek) for (const message of messages) message.handled = true;
      return { messages: messages.map(publicCheckMail) };
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      materializePending(world, args);
      const messages = read();
      if (messages.length > 0) {
        if (!peek) for (const message of messages) message.handled = true;
        return { messages: messages.map(publicCheckMail) };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { messages: [], timedOut: true };
      saveWorld(world);
      releaseLock();
      sleepSync(Math.min(50, remaining));
      acquireLock();
      refreshWorld(world);
    }
  }
  if (group === 'orchestration' && action === 'inbox') {
    world.roleCounts ??= { agentRead: 0, itemShow: 0, inbox: 0, check: 0 };
    world.roleCounts.inbox += 1;
    const full = has(args, '--full') || process.env.FAKE_ORCA_INBOX_FULL === '1';
    if (full && process.env.FAKE_ORCA_INBOX_FULL_FAIL === '1') fail('inbox_unavailable', 'simulated inbox read failure');
    if (full && process.env.FAKE_ORCA_INBOX_FULL_EMPTY === '1') return { messages: [], count: 0 };
    if (process.env.FAKE_ORCA_INBOX_EMPTY === '1') return { messages: [], count: 0 };
    if (Array.isArray(world.pendingBotReplies)) {
      for (const entry of world.pendingBotReplies) {
        if (entry && entry.holdUntilProgressMail && entry.progressMailSeen && entry.inboxAfterProgress === undefined) {
          entry.inboxAfterProgress = world.calls.length;
        }
      }
    }
    const runId = normalizeRunId(flag(args, '--run') ?? '');
    if (!world.runs.some((run) => run.id === runId)) fail('run_not_found', `no Run ${runId}`);
    const limit = Number(flag(args, '--limit') ?? 100);
    const messages = [...world.orchestrationMessages]
      .filter((message) => message.run_id === runId)
      .reverse()
      .slice(0, limit);
    const publicMessages = messages.map((message) => publicInboxMail(message, full));
    if (full && process.env.FAKE_ORCA_INBOX_TRUNCATED === '1') {
      return { messages: publicMessages, count: publicMessages.length + 1, nextCursor: 'next-page', hasMore: true };
    }
    if (full && process.env.FAKE_ORCA_INBOX_TRUNCATED_OMIT_FORMAL === '1') {
      const visible = messages
        .filter((message) => message.type !== 'handoff' && !message.payload?.botAnswer)
        .map((message) => publicInboxMail(message, full));
      return { messages: visible, count: messages.length, nextCursor: 'next-page', hasMore: true };
    }
    if (full && process.env.FAKE_ORCA_INBOX_MALFORMED === '1') {
      return { messages: [...publicMessages, null], count: publicMessages.length + 1 };
    }
    return { messages: publicMessages, count: publicMessages.length };
  }
  if (group === 'orchestration' && action === 'task-list') {
    const runId = normalizeRunId(flag(args, '--run') ?? '');
    if (!world.runs.some((run) => run.id === runId)) fail('run_not_found', `no Run ${runId}`);
    if (process.env.FAKE_ORCA_TASK_LIST_FAIL === '1') fail('orchestration_unavailable', 'Run task list is unavailable');
    if (process.env.FAKE_ORCA_TASK_LIST_MALFORMED === '1') {
      return { runId, legacyReadOnly: false, tasks: null, count: 0 };
    }
    if (process.env.FAKE_ORCA_TASK_LIST_INCOMPLETE === '1') {
      return { runId, legacyReadOnly: false, tasks: [], count: 1, nextCursor: 'next-page' };
    }
    if (process.env.FAKE_ORCA_TASK_LIST_LEGACY === '1') {
      return { runId, legacyReadOnly: true, tasks: [], count: 0 };
    }
    const tasks = (Array.isArray(world.tasks) ? world.tasks : [])
      .filter((task) => task && (task.run_id === runId || task.runId === runId));
    return { runId, legacyReadOnly: false, tasks, count: tasks.length };
  }
  if (group === 'chat' && action === 'rename') {
    if (process.env.FAKE_ORCA_CHAT_RENAME_FAIL === '1') fail('incompatible_runtime', 'Cannot rename chats');
    const chatId = normalizeChatId(flag(args, '--session') ?? '');
    const name = flag(args, '--name');
    const chat = world.botChats.find((candidate) => candidate.id === chatId && !candidate.closed && !candidate.home);
    if (!chat || !name) fail('invalid_argument', 'Expected an open chat ID and name');
    chat.title = name;
    if (shouldLoseReply(world, ['chat-rename'])) return lostReply('transport failure after rename');
    return { applied: true, name };
  }
  if (group === 'bot' && action === 'item' && rest[0] === 'show') {
    world.roleCounts ??= { agentRead: 0, itemShow: 0, inbox: 0, check: 0 };
    world.roleCounts.itemShow += 1;
    const itemUidForCount = rest[1];
    world.itemShowCounts ??= {};
    world.itemShowCounts[itemUidForCount] = (world.itemShowCounts[itemUidForCount] ?? 0) + 1;
    const readerThreadId = process.env.ORCA_FAKE_READER_THREAD_ID ?? '';
    const readerRunId = process.env.ORCA_FAKE_READER_RUN_ID ?? '';
    world.itemShowReaderCounts ??= {};
    const readerKey = readerCountKey(itemUidForCount, readerThreadId, readerRunId);
    world.itemShowReaderCounts[readerKey] = (world.itemShowReaderCounts[readerKey] ?? 0) + 1;
    const count = world.calls.filter((c) => c.args.slice(0, 3).join(' ') === 'bot item show').length;
    const readTarget = Number(process.env.FAKE_ORCA_HOLD_FINAL_UNTIL_ITEM_READ_COUNT ?? 0);
    if (readTarget > 0 && count >= readTarget && Array.isArray(world.pendingBotReplies)) {
      for (const entry of world.pendingBotReplies) {
        const gate = gateReader(entry);
        if (entry && entry.holdUntilItemReads && entry.readsDoneCall === undefined
          && readerMatches(gate.threadId, gate.runId, readerThreadId, readerRunId)) {
          entry.readsDoneCall = world.calls.length;
        }
      }
    }
    if (process.env.FAKE_ORCA_ITEM_DENY === '1' || count > Number(process.env.FAKE_ORCA_ITEM_DENY_AFTER ?? Infinity)) {
      fail('permission_denied', 'Item is not readable');
    }
    const uid = rest[1];
    const item = world.items.find((i) => i.uid === uid);
    if (!item) fail('item_not_found', 'Item is unavailable');
    if (process.env.FAKE_ORCA_ITEM_EVENTS_ON_READ === '1') {
      // Deliver exactly one pending event per read so progress order never
      // depends on how fast the bridge polls under parallel test load.
      const heldFinal = (world.pendingBotReplies ?? []).some((entry) => entry && entry.holdUntilItemEvents);
      const next = [...(world.pendingItemEvents ?? [])]
        .filter((pending) => pending && pending.uid === uid && (!pending.late || !heldFinal)
          && readerMatches(readerThreadId, readerRunId, pending.threadId, pending.runId))
        .sort((a, b) => a.deliverAt - b.deliverAt)[0];
      if (next) {
        world.pendingItemEvents.splice(world.pendingItemEvents.indexOf(next), 1);
        next.event.id = `e${world.nextItemEvent++}`;
        item.events.push(next.event);
        if (next.event.kind === 'status') item.status = next.event.data.to;
      }
    }
    if (Array.isArray(world.pendingBotReplies)) {
      const hasReaderPendingEvent = (world.pendingItemEvents ?? []).some((pending) =>
        pending && pending.uid === uid && !pending.late
        && readerMatches(readerThreadId, readerRunId, pending.threadId, pending.runId));
      if (!hasReaderPendingEvent) {
        for (const entry of world.pendingBotReplies) {
          const gate = gateReader(entry);
          if (entry && entry.holdUntilItemEvents === uid && entry.eventsDrainedCall === undefined
            && readerMatches(gate.threadId, gate.runId, readerThreadId, readerRunId)) {
            entry.eventsDrainedCall = world.calls.length;
          }
        }
    }
      for (const entry of world.pendingBotReplies) {
        const gate = gateReader(entry);
        if (entry && entry.holdUntilItemRead === uid && entry.itemReadCall === undefined
          && readerMatches(gate.threadId, gate.runId, readerThreadId, readerRunId)) {
          entry.itemReadCall = world.calls.length;
        }
      }
    }
    const after = flag(args, '--after');
    let events = item.events;
    if (after && process.env.FAKE_ORCA_ITEM_REPLAY !== '1') events = events.filter((e) => BigInt(e.id.slice(1)) > BigInt(after.slice(1)));
    if (process.env.FAKE_ORCA_ITEM_SLIDING) events = events.slice(-Number(process.env.FAKE_ORCA_ITEM_SLIDING));
    if (process.env.FAKE_ORCA_ITEM_NO_EVENTS === '1') events = [];
    const { events: omitted, ...publicItem } = item;
    // Real public shape: the Item reports its true latest event id and the
    // CLI returns one oldest-first page with nextCursor while more remain.
    const latestEventId = item.events.length ? item.events[item.events.length - 1].id : undefined;
    const withLatest = { ...publicItem, ...(latestEventId ? { lastEventId: latestEventId } : {}) };
    if (process.env.FAKE_ORCA_ITEM_MALFORMED === '1') return { item: { ...withLatest, uid: 'not-a-uuid' }, events };
    const pageSize = Number(process.env.FAKE_ORCA_ITEM_PAGE_SIZE ?? 50);
    const page = events.slice(0, pageSize);
    const nextCursor = process.env.FAKE_ORCA_ITEM_CURSOR_STUCK
      ? process.env.FAKE_ORCA_ITEM_CURSOR_STUCK
      : (events.length > pageSize ? page[page.length - 1].id : undefined);
    return { item: withLatest, events: page, ...(nextCursor ? { nextCursor } : {}) };
  }
  if (group === 'bot' && action === 'chats') {
    if (rest[0] === 'open') {
      if (process.env.FAKE_ORCA_BOT_CHAT_OPEN_FAIL === '1') fail('open_failed', 'bot chat cannot be reopened');
      const openArgs = rest.slice(1);
      const chatIdArg = positional(openArgs, ['--bot'])[0];
      if (!chatIdArg) fail('invalid_argument', 'Missing <chat-id>');
      const botName = flag(args, '--bot');
      const chat = world.botChats.find((candidate) => (!botName || candidate.bot === botName) && normalizeChatId(candidate.id) === normalizeChatId(chatIdArg));
      if (!chat) fail('bot_chat_not_found', `no bot chat ${chatIdArg}`);
      chat.closed = false;
      delete chat.reason;
      chat.lastActivityAt = Date.now();
      return { focused: false, title: chat.title, chatId: chat.id, bot: chat.bot };
    }
    const botName = flag(args, '--bot');
    const all = has(args, '--all');
    const chats = world.botChats
      .filter((candidate) => (!botName || candidate.bot === botName) && (all || candidate.closed !== true))
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
      .map(({ bot, entries, ...chat }) => chat);
    return { bot: botName ?? null, chats };
  }
  if (group === 'repo' && action === 'list') return { repos: world.repos };
  if (group === 'repo' && action === 'add') {
    const path = flag(args, '--path');
    const kind = flag(args, '--kind') ?? 'git';
    const existing = world.repos.find((repo) => repo.path === path);
    if (existing) return { repo: existing };
    const repo = { id: randomUUID(), path, kind, displayName: path.split('/').pop() };
    world.repos.push(repo);
    if (kind === 'git') {
      world.worktrees.push({ id: `${repo.id}::${path}`, instanceId: randomUUID(), repoId: repo.id, path, branch: 'refs/heads/main', head: 'deadbeef', isMainWorktree: true });
    }
    return { repo };
  }
  if (group === 'worktree' && action === 'list') {
    const repo = flag(args, '--repo');
    const repoId = repo?.startsWith('id:') ? repo.slice(3) : undefined;
    return { worktrees: repoId ? world.worktrees.filter((row) => row.repoId === repoId) : world.worktrees };
  }
  if (group === 'worktree' && action === 'create') {
    const repoId = (flag(args, '--repo') ?? '').replace(/^id:/, '');
    let name = flag(args, '--name');
    const agentName = flag(args, '--agent');
    const surface = flag(args, '--surface') ?? 'chat';
    const retryLaunch = flag(args, '--retry-launch');
    if (retryLaunch && world.operations[retryLaunch]) return world.operations[retryLaunch];
    const repo = world.repos.find((candidate) => candidate.id === repoId);
    if (!repo) fail('repo_not_found', `no repo ${repoId}`);
    const parentSelector = flag(args, '--parent-worktree');
    const parent = parentSelector
      ? (parentSelector.startsWith('path:') ? longestPrefix(world.worktrees, parentSelector.slice(5)) : world.worktrees.find((row) => row.id === parentSelector))
      : undefined;
    if (parentSelector && !parent) fail('parent_not_found', `no parent worktree ${parentSelector}`);
    let finalName = name;
    for (let suffix = 2; world.worktrees.some((row) => row.path.endsWith(`/${finalName}`)); suffix += 1) {
      finalName = `${name}-${suffix}`;
    }
    name = finalName;
    const worktree = {
      id: `${repo.id}::${repo.path}/.wt/${name}`,
      instanceId: randomUUID(),
      repoId: repo.id,
      path: `${repo.path}/.wt/${name}`,
      branch: `refs/heads/bridge/${name}`,
      head: 'deadbeef',
      isMainWorktree: false,
      ...(parent ? { parentWorktreeId: parent.id } : {}),
    };
    world.worktrees.push(worktree);
    if (process.env.FAKE_ORCA_LAUNCH_UNKNOWN === '1') {
      const operationId = retryLaunch ?? `op-${randomUUID()}`;
      world.operations[operationId] = {
        worktree: { id: worktree.id, path: worktree.path, branch: worktree.branch },
        launch: launchFor(createAgent(world, agentName, surface, worktree.id), surface),
      };
      return {
        __error: {
          code: 'agent_session_operation_unknown',
          message: 'Orca could not confirm the launch outcome; the agent may already be running.',
          data: {
            launchOutcome: 'unknown',
            retrySafe: true,
            operationId,
            recoveryCommand: ['orca', 'worktree', 'create', '--retry-launch', operationId],
          },
        },
      };
    }
    const agent = createAgent(world, agentName, surface, worktree.id);
    const result = {
      worktree: { id: worktree.id, path: worktree.path, branch: worktree.branch },
      ...launchFor(agent, surface, worktree.id),
    };
    const operationId = retryLaunch ?? `op-${randomUUID()}`;
    world.operations[operationId] = result;
    if (process.env.FAKE_ORCA_LOST_REPLY === 'worktree-create') {
      return lostReply('runtime_timeout: reply lost', process.env.FAKE_ORCA_LOST_REPLY_SILENT ? '' : `--retry-launch ${operationId}`);
    }
    return result;
  }
  if (group === 'agent' && action === 'launch') {
    const agentName = flag(args, '--agent');
    const surface = flag(args, '--surface') ?? 'chat';
    const selector = flag(args, '--worktree') ?? '';
    const retryLaunch = flag(args, '--retry-launch');
    if (retryLaunch && world.operations[retryLaunch]) return world.operations[retryLaunch];
    const worktree = selector.startsWith('path:')
      ? longestPrefix(world.worktrees, selector.slice(5))
      : world.worktrees.find((row) => row.id === selector);
    const folderRepo = !worktree && selector.startsWith('path:')
      ? longestPrefix(world.repos.filter((repo) => repo.kind === 'folder'), selector.slice(5))
      : undefined;
    if (!worktree && folderRepo) {
      world.worktrees.push({ id: `${folderRepo.id}::${folderRepo.path}`, instanceId: randomUUID(), repoId: folderRepo.id, path: folderRepo.path, isMainWorktree: true });
    }
    const target = worktree ?? world.worktrees.at(-1);
    if (!target) fail('worktree_not_found', `no worktree for ${selector}`);
    const agent = createAgent(world, agentName, surface, target.id);
    const result = launchFor(agent, surface, target.id);
    const operationId = retryLaunch ?? `op-${randomUUID()}`;
    world.operations[operationId] = result;
    if (process.env.FAKE_ORCA_LOST_REPLY === 'agent-launch') {
      return lostReply('runtime_timeout: reply lost', process.env.FAKE_ORCA_LOST_REPLY_SILENT ? '' : `--retry-launch ${operationId}`);
    }
    return result;
  }
  if (group === 'agent' && action === 'list') {
    const selector = flag(args, '--worktree');
    const agents = selector ? world.agents.filter((agent) => matchesWorktree(world, agent.worktreeId, selector)) : world.agents;
    // Real Orca agent rows carry no terminal handle; mirror that on request.
    return { agents: agents.map((agent) => (process.env.FAKE_ORCA_NO_TERMINAL_HANDLE === '1' ? { ...agent, terminalHandle: undefined } : agent)) };
  }
  if (group === 'agent' && action === 'show') {
    const id = normalizeSession(positional(rest, [])[0]);
    const agent = world.agents.find((candidate) => candidate.orcaSessionId === id);
    if (agent) return { orcaSessionId: agent.orcaSessionId, places: [agent] };
    const chat = world.botChats.find((candidate) => normalizeChatId(candidate.id) === id);
    if (!chat) fail('not_found', `no agent ${id}`);
    if (process.env.FAKE_ORCA_AGENT_SHOW_FAIL === '1') fail('agent_unavailable', `state unavailable for ${id}`);
    if (process.env.FAKE_ORCA_AGENT_SHOW_NO_PLACES === '1') return { orcaSessionId: chat.id, kind: 'chat', places: [] };
    const state = process.env.FAKE_ORCA_AGENT_SHOW_STATE ?? botChatState(chat);
    const places = [{
      orcaSessionId: chat.id,
      kind: 'chat',
      agent: process.env.FAKE_ORCA_BOT_CHAT_AGENT ?? 'codex',
      state,
      ...(chat.worktreeId ? { worktreeId: chat.worktreeId } : {}),
      ...(chat.title ? { title: chat.title } : {}),
    }];
    if (process.env.FAKE_ORCA_AGENT_SHOW_MALFORMED === '1') {
      places.push({ orcaSessionId: chat.id, kind: 'chat' });
    }
    return {
      orcaSessionId: chat.id,
      kind: 'chat',
      places,
    };
  }
  if (group === 'agent' && action === 'send') {
    const retryRequest = flag(args, '--retry-request');
    if (retryRequest && world.receipts[retryRequest]) return { requestId: retryRequest };
    const id = normalizeSession(positional(rest, ['--retry-request'])[0]);
    const text = positional(rest, ['--retry-request'])[1];
    const agent = world.agents.find((candidate) => candidate.orcaSessionId === id);
    if (!agent) fail('not_found', `no agent ${id}`);
    if (agent.kind !== 'chat') fail('terminal_refused', 'terminal agents are refused');
    const requestId = `req-${randomUUID()}`;
    world.receipts[requestId] = { agentId: agent.orcaSessionId, text };
    startTurn(world, agent, text);
    if (process.env.FAKE_ORCA_LOST_REPLY === 'agent-send') {
      return lostReply('transport failure after accept', process.env.FAKE_ORCA_LOST_REPLY_SILENT ? '' : `--retry-request ${requestId}`);
    }
    return { status: 'accepted', receipt: { requestId, orcaSessionId: agent.orcaSessionId }, mutation: { requestId } };
  }
  if (group === 'agent' && action === 'wait') {
    const requestId = positional(rest, ['--timeout'])[0];
    const receipt = world.receipts[requestId];
    if (!receipt) fail('not_found', `no receipt ${requestId}`);
    const agent = world.agents.find((candidate) => candidate.orcaSessionId === receipt.agentId);
    waitWithinBudget(world, agent, Number(flag(args, '--timeout') ?? 60) * 1000);
    settleIfDue(world, agent);
    const override = process.env.FAKE_ORCA_WAIT_OUTCOME;
    const outcome = override ?? (agent.state === 'done' ? 'done' : 'timed_out');
    process.exitCode = outcome === 'done' ? 0 : outcome === 'timed_out' ? 2 : 1;
    return { requestId, orcaSessionId: agent.orcaSessionId, status: outcome, turn: 'own', outcome: outcome === 'done' ? 'success' : outcome };
  }
  if (group === 'agent' && action === 'read') {
    world.roleCounts ??= { agentRead: 0, itemShow: 0, inbox: 0, check: 0 };
    world.roleCounts.agentRead += 1;
    const id = normalizeSession(positional(rest, ['--limit'])[0]);
    const limit = Number(flag(args, '--limit') ?? 20);
    if (process.env.FAKE_ORCA_AGENT_READ_FAIL === '1') fail('agent_no_transcript', `no transcript for ${id}`);
    const agent = world.agents.find((candidate) => candidate.orcaSessionId === id);
    if (agent) {
      settleIfDue(world, agent);
      return { orcaSessionId: agent.orcaSessionId, entries: agent.entries.slice(-limit), state: agent.state };
    }
    const chat = world.botChats.find((candidate) => normalizeChatId(candidate.id) === id);
    if (!chat) fail('not_found', `no agent ${id}`);
    if (process.env.FAKE_ORCA_CHAT_GROWTH_ON_READ === '1') {
      // Deliver one chat growth entry per poll read so progress snapshots never
      // depend on poll timing under parallel test load.
      const next = [...(world.pendingChatEntries ?? [])]
        .filter((pending) => pending && pending.chatId === chat.id)
        .sort((a, b) => a.deliverAt - b.deliverAt)[0];
      if (next) {
        world.pendingChatEntries.splice(world.pendingChatEntries.indexOf(next), 1);
        applyChatEntry(chat, next.entry, Date.now());
      }
    }
    const pendingGrowth = (world.pendingChatEntries ?? []).some((pending) => pending && pending.chatId === chat.id);
    if (Array.isArray(world.pendingBotReplies) && !pendingGrowth) {
      for (const entry of world.pendingBotReplies) {
        if (entry && entry.holdUntilProgressRead === chat.id && entry.progressReadCall === undefined) {
          entry.progressReadCall = world.calls.length;
        }
      }
    }
    const malformed = process.env.FAKE_ORCA_AGENT_READ_MALFORMED === '1';
    let entries = malformed ? { malformed: true } : chatEntriesForRead(chat).slice(-limit);
    if (!malformed && process.env.FAKE_ORCA_AGENT_READ_MALFORMED_ENTRY === '1') {
      entries = [...entries, null];
    }
    if (!malformed && process.env.FAKE_ORCA_AGENT_READ_SHORTENED_TOOL === '1' && Array.isArray(entries)) {
      const finalEntry = entries.at(-1);
      entries = [...entries.slice(0, -1), { kind: 'tool', name: 'shell', state: 'completed', shortened: true },
        ...(finalEntry === undefined ? [] : [finalEntry])];
    }
    const limited = process.env.FAKE_ORCA_AGENT_READ_LIMITED === '1';
    const limitedMissing = process.env.FAKE_ORCA_AGENT_READ_LIMITED_MISSING === '1';
    const state = process.env.FAKE_ORCA_AGENT_READ_STATE ?? botChatState(chat);
    return {
      orcaSessionId: chat.id,
      kind: 'chat',
      agent: process.env.FAKE_ORCA_BOT_CHAT_AGENT ?? 'codex',
      source: 'chat',
      entries,
      ...(limitedMissing ? {} : { limited }),
      state,
    };
  }
  if (group === 'terminal' && action === 'send') {
    const retryRequest = flag(args, '--retry-request');
    if (retryRequest && world.receipts[retryRequest]) return { handle: flag(args, '--terminal'), submission: { kind: 'submitted' } };
    const handle = flag(args, '--terminal');
    const text = flag(args, '--text');
    const terminal = world.terminals.find((candidate) => candidate.handle === handle);
    if (!terminal) fail('not_found', `no terminal ${handle}`);
    if (terminal.status === 'exited') fail('terminal_exited', `terminal ${handle} exited`);
    const requestId = `req-${randomUUID()}`;
    world.receipts[requestId] = { terminalHandle: handle, text };
    terminal.tail.push(`$ ${text}`);
    const agent = world.agents.find((candidate) => candidate.terminalHandle === handle);
    if (agent) startTurn(world, agent, text);
    if (process.env.FAKE_ORCA_LOST_REPLY === 'terminal-send') {
      return lostReply('transport failure after accept', process.env.FAKE_ORCA_LOST_REPLY_SILENT ? '' : `--retry-request ${requestId}`);
    }
    return { handle, send: { prompt: { requestId } } };
  }
  if (group === 'terminal' && action === 'wait') {
    const handle = flag(args, '--terminal');
    const terminal = world.terminals.find((candidate) => candidate.handle === handle);
    if (!terminal) fail('not_found', `no terminal ${handle}`);
    if (terminal.status === 'exited') fail('terminal_exited', 'terminal_exited');
    const agent = world.agents.find((candidate) => candidate.terminalHandle === handle);
    waitWithinBudget(world, agent, Number(flag(args, '--timeout-ms') ?? 0));
    if (agent) settleIfDue(world, agent);
    const satisfied = process.env.FAKE_ORCA_IDLE !== 'false' && (!agent || agent.state === 'done');
    process.exitCode = satisfied ? 0 : 2;
    return { wait: { handle, condition: 'tui-idle', satisfied, status: terminal.status, exitCode: null, ...(satisfied ? {} : { blockedReason: 'agent-update-prompt' }) } };
  }
  if (group === 'terminal' && action === 'show') {
    const handle = flag(args, '--terminal');
    const terminal = world.terminals.find((candidate) => candidate.handle === handle);
    if (!terminal) fail('not_found', `no terminal ${handle}`);
    if (process.env.FAKE_ORCA_SLEEPING === '1') {
      return { terminal: { handle: terminal.handle, ptyId: null, connected: false, writable: false, orphaned: false } };
    }
    return { terminal: { handle: terminal.handle, connected: terminal.status !== 'exited', writable: terminal.status !== 'exited', orphaned: terminal.status === 'exited', ...(terminal.status === 'exited' ? { exitCause: { kind: 'operator_close' } } : {}) } };
  }
  if (group === 'terminal' && action === 'list') {
    const selector = flag(args, '--worktree');
    const agents = world.agents.filter((agent) => agent.terminalHandle && (!selector || matchesWorktree(world, agent.worktreeId, selector)));
    return {
      terminals: agents.map((agent) => {
        const terminal = world.terminals.find((candidate) => candidate.handle === agent.terminalHandle);
        return { handle: agent.terminalHandle, worktreeId: agent.worktreeId, connected: terminal?.status !== 'exited', writable: terminal?.status !== 'exited', title: 'fake' };
      }),
    };
  }
  if (group === 'terminal' && action === 'close') {
    const handle = flag(args, '--terminal');
    const terminal = world.terminals.find((candidate) => candidate.handle === handle);
    if (!terminal) fail('not_found', `no terminal ${handle}`);
    terminal.status = 'exited';
    if (process.env.FAKE_ORCA_CLOSE_UNPROVEN === '1') {
      terminal.status = 'running';
      return { close: { handle: terminal.handle, tabId: 'tab-1', ptyKilled: false, ptyStopVerdict: 'unverifiable' } };
    }
    return { close: { handle: terminal.handle, tabId: 'tab-1', ptyKilled: true } };
  }
  if (group === 'terminal' && action === 'read') {
    const handle = flag(args, '--terminal');
    const terminal = world.terminals.find((candidate) => candidate.handle === handle);
    if (!terminal) fail('not_found', `no terminal ${handle}`);
    return { terminal: { handle, status: terminal.status, tail: terminal.tail, nextCursor: null } };
  }
  fail('unknown_command', `fake orca does not implement ${args.join(' ')}`);
}

function createAgent(world, agentName, surface, worktreeId) {
  const orcaSessionId = randomUUID();
  const terminalHandle = surface === 'terminal' ? `term_${randomUUID().slice(0, 8)}` : undefined;
  const agent = {
    orcaSessionId,
    kind: surface,
    agent: agentName,
    state: 'done',
    worktreeId,
    ...(terminalHandle ? { terminalHandle } : {}),
    entries: [],
  };
  world.agents.push(agent);
  if (terminalHandle) world.terminals.push({ handle: terminalHandle, status: 'running', tail: [] });
  return agent;
}

function launchFor(agent, surface, worktreeId) {
  if (surface === 'chat') {
    return {
      outcome: { kind: 'structured', sessionId: agent.orcaSessionId, handle: `structured-agent-session-${agent.orcaSessionId}`, tabId: `structured-agent-session-${agent.orcaSessionId}` },
      worktreeId,
      receipt: { mode: 'structured', preferred: 'structured', reason: 'requested', detail: 'Started a structured chat session, as requested.' },
      operationId: `op-${randomUUID()}`,
    };
  }
  return {
    outcome: { kind: 'terminal', handle: agent.terminalHandle, paneKey: randomUUID() },
    worktreeId,
    receipt: { mode: 'terminal', preferred: 'terminal', reason: 'requested', detail: 'Started a terminal agent, as requested.' },
    operationId: `op-${randomUUID()}`,
  };
}

function startTurn(world, agent, text) {
  agent.entries.push({ kind: 'message', role: 'user', text });
  agent.state = 'working';
  const delay = Number(process.env.FAKE_ORCA_TURN_DELAY_MS ?? 0);
  agent.pendingUntil = Date.now() + delay;
  agent.pendingReply = `Echo: ${text}`;
  if (delay === 0) settle(world, agent);
}

function settleIfDue(world, agent) {
  if (agent && agent.state === 'working' && Date.now() >= (agent.pendingUntil ?? 0)) settle(world, agent);
}

// Mirror the real CLI: block for up to the caller's budget while the turn is
// still running, so a caller that re-waits later can observe completion.
function waitWithinBudget(world, agent, budgetMs) {
  if (!agent || agent.state !== 'working') return;
  const remaining = (agent.pendingUntil ?? 0) - Date.now();
  if (remaining > 0 && budgetMs > 0) sleepSync(Math.min(remaining, budgetMs));
}

function settle(world, agent) {
  agent.entries.push({ kind: 'message', role: 'assistant', text: agent.pendingReply ?? 'done' });
  agent.state = 'done';
  delete agent.pendingReply;
  delete agent.pendingUntil;
}

function normalizeSession(id) {
  return id?.replace(/^orca_session_id:/, '');
}

function matchesWorktree(world, worktreeId, selector) {
  if (selector.startsWith('path:')) {
    const row = longestPrefix(world.worktrees, selector.slice(5));
    return row ? row.id === worktreeId : false;
  }
  if (selector.startsWith('id:')) return selector.slice(3) === worktreeId;
  return selector === worktreeId;
}

function longestPrefix(rows, target) {
  let best;
  for (const row of rows) {
    if (target === row.path || target.startsWith(`${row.path}/`)) {
      if (!best || row.path.length > best.path.length) best = row;
    }
  }
  return best;
}
