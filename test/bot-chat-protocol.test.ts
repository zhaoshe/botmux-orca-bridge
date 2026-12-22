import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BOT_CHAT_FINAL_PREFIX,
  BOT_CHAT_PROGRESS_PREFIX,
  BOT_CHAT_PROTOCOL_SCHEMA,
  classifyBotChatMail,
  findBotChatFinalInMail,
  formatBotChatProtocolBlock,
  orderBotChatMessages,
  processBotChatMessages,
  type BotChatExpectedTurn,
  type BotChatProgressState,
} from '../src/bot-chat-protocol.js';
import type { OrchestrationMail } from '../src/orca/adapter.js';

const protocol = {
  runId: 'run_test',
  chatId: 'chat-1',
  turnId: 'turn-1',
  generation: 2,
  requestTag: 'tag-1',
};

const expected: BotChatExpectedTurn = {
  ...protocol,
  questionId: 'msg_question',
  subject: 'botmux: turn turn-1',
};

function payload(kind: 'progress' | 'final', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: BOT_CHAT_PROTOCOL_SCHEMA,
    kind,
    turnId: protocol.turnId,
    requestTag: protocol.requestTag,
    generation: protocol.generation,
    chatId: protocol.chatId,
    ...overrides,
  };
}

function mail(overrides: Partial<OrchestrationMail> = {}): OrchestrationMail {
  return {
    id: 'msg_1',
    type: 'status',
    from: `orca_session_id:${protocol.chatId}`,
    to: `run:${protocol.runId}`,
    subject: 'botmux bridge progress',
    body: 'PROGRESS_1',
    payload: payload('progress'),
    threadId: expected.questionId,
    sequence: 1,
    createdAt: '2026-12-22T08:00:00.000Z',
    raw: {},
    ...overrides,
  };
}

function state(): BotChatProgressState {
  return { seenMessageIds: new Set(), seenProgressBodies: new Set() };
}

test('structured payload classifies progress and final without natural-language guesses', () => {
  const progress = classifyBotChatMail(mail(), expected);
  assert.equal(progress.kind, 'structured');
  if (progress.kind === 'structured') {
    assert.equal(progress.message.kind, 'progress');
    assert.equal(progress.message.body, 'PROGRESS_1');
  }
  const final = classifyBotChatMail(mail({ id: 'msg_2', body: 'FINAL_TEXT', payload: payload('final') }), expected);
  assert.equal(final.kind, 'structured');
  if (final.kind === 'structured') {
    assert.equal(final.message.kind, 'final');
    assert.equal(final.message.body, 'FINAL_TEXT');
  }
});

test('structured payload is rejected for wrong turn, generation, requestTag, source, type or thread', () => {
  const cases: Array<[string, OrchestrationMail]> = [
    ['wrong turn', mail({ payload: payload('progress', { turnId: 'turn-other' }) })],
    ['wrong generation', mail({ payload: payload('progress', { generation: 1 }) })],
    ['wrong requestTag', mail({ payload: payload('progress', { requestTag: 'other-tag' }) })],
    ['wrong payload chatId', mail({ payload: payload('progress', { chatId: 'chat-other' }) })],
    ['wrong source', mail({ from: 'orca_session_id:chat-other' })],
    ['wrong type', mail({ type: 'question' })],
    ['wrong thread', mail({ threadId: 'msg_other' })],
    ['wrong target', mail({ to: 'run:run_other' })],
    ['empty body', mail({ body: '   ' })],
  ];
  for (const [label, candidate] of cases) {
    const classified = classifyBotChatMail(candidate, expected);
    assert.equal(classified.kind, 'invalid-structured', label);
  }
});

test('reply-body envelopes are machine parsed and unmarked replies stay legacy', () => {
  const finalHeader = `${BOT_CHAT_FINAL_PREFIX}${JSON.stringify(payload('final'))}\nFINAL_BODY`;
  const final = classifyBotChatMail(mail({ body: finalHeader }), expected);
  assert.equal(final.kind, 'structured');
  if (final.kind === 'structured') {
    assert.equal(final.message.kind, 'final');
    assert.equal(final.message.body, 'FINAL_BODY');
  }
  const progressHeader = `${BOT_CHAT_PROGRESS_PREFIX}${JSON.stringify(payload('progress'))}\n\nPROGRESS_BODY`;
  const envelopeMail = mail({ body: progressHeader });
  delete envelopeMail.payload;
  const progress = classifyBotChatMail(envelopeMail, expected);
  assert.equal(progress.kind, 'structured');
  if (progress.kind === 'structured') {
    assert.equal(progress.message.kind, 'progress');
    assert.equal(progress.message.body, 'PROGRESS_BODY');
  }
  const malformed = classifyBotChatMail(mail({ body: `${BOT_CHAT_FINAL_PREFIX}{not-json\nFINAL` }), expected);
  assert.equal(malformed.kind, 'invalid-structured');
  const wrongReplyRequest = classifyBotChatMail(
    mail({ body: finalHeader, payload: { requestId: 'msg_other', botAnswer: {} } }),
    expected,
  );
  assert.equal(wrongReplyRequest.kind, 'invalid-structured');
  const legacy = classifyBotChatMail(mail({
    body: 'legacy progress',
    payload: { requestId: expected.questionId, botAnswer: { body: 'legacy' } },
  }), expected);
  assert.equal(legacy.kind, 'legacy');
});

test('protocol-v1 ignores unmarked legacy replies; pre-protocol turns keep legacy final compatibility', () => {
  const legacy = mail({
    id: 'msg_legacy',
    subject: `Re: ${expected.subject}`,
    body: 'LEGACY_PROGRESS',
    payload: { requestId: expected.questionId, botAnswer: { body: 'LEGACY_PROGRESS' } },
  });
  const v1 = processBotChatMessages([legacy], expected, state());
  assert.equal(v1.final, undefined);
  assert.equal(v1.progress.length, 0);
  assert.equal(v1.ignored.length, 1);
  assert.match(v1.ignored[0]?.reason ?? '', /legacy orchestration reply ignored/);

  const legacyExpected: BotChatExpectedTurn = {
    runId: expected.runId,
    chatId: expected.chatId,
    turnId: expected.turnId,
    generation: expected.generation,
    questionId: expected.questionId,
    subject: expected.subject,
  };
  assert.equal(findBotChatFinalInMail([legacy], legacyExpected), 'LEGACY_PROGRESS');
  const batch = processBotChatMessages([legacy], legacyExpected, state());
  assert.equal(batch.final, 'LEGACY_PROGRESS');
  assert.equal(batch.progress.length, 0);
});

test('ordering, message-id dedupe, body dedupe and first-final stop are deterministic', () => {
  const messages: OrchestrationMail[] = [
    mail({ id: 'msg_final_2', sequence: 6, body: 'SECOND_FINAL', payload: payload('final') }),
    mail({ id: 'msg_late', sequence: 5, body: 'AFTER_FINAL', payload: payload('progress') }),
    mail({ id: 'msg_final_1', sequence: 4, body: 'FIRST_FINAL', payload: payload('final') }),
    mail({ id: 'msg_p2', sequence: 3, body: 'P2', payload: payload('progress') }),
    mail({ id: 'msg_p1_dup_id', sequence: 2, body: 'P1', payload: payload('progress') }),
    mail({ id: 'msg_p1', sequence: 1, body: 'P1', payload: payload('progress') }),
  ];
  const ordered = orderBotChatMessages(messages).map((item) => item.id);
  assert.deepEqual(ordered, ['msg_p1', 'msg_p1_dup_id', 'msg_p2', 'msg_final_1', 'msg_late', 'msg_final_2']);

  const progressState = state();
  const batch = processBotChatMessages(messages, expected, progressState);
  assert.deepEqual(batch.progress, ['P1', 'P2']);
  assert.equal(batch.final, 'FIRST_FINAL');

  const second = processBotChatMessages(messages, expected, progressState);
  assert.deepEqual(second.progress, []);
  assert.equal(second.final, undefined);
});

test('same message id is processed once across check batches', () => {
  const first = mail({ id: 'msg_once', body: 'ONLY_ONCE', payload: payload('progress') });
  const progressState = state();
  assert.deepEqual(processBotChatMessages([first], expected, progressState).progress, ['ONLY_ONCE']);
  assert.deepEqual(processBotChatMessages([first], expected, progressState).progress, []);
});

test('protocol block exposes exact structured context and both channel rules', () => {
  const block = formatBotChatProtocolBlock(protocol);
  assert.match(block, /<botmux_bridge_protocol version="1"/);
  assert.ok(block.includes(JSON.stringify(protocol)));
  assert.ok(block.includes(BOT_CHAT_FINAL_PREFIX));
  assert.ok(block.includes(BOT_CHAT_PROGRESS_PREFIX));
  assert.match(block, /Do not call `botmux send`/);
  assert.match(block, /Do not use `orca orchestration reply` for progress/);
  assert.match(block, /Preferred channel for BOTH progress and final/);
  assert.ok(block.includes('${ORCA_CLI_COMMAND:-orca}'));
});
