import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OrchestrationMail, OrchestrationTaskListResult, ReadEntry } from '../src/orca/adapter.js';
import {
  BOTMUX_NOTHING_TO_SEND_SENTINEL,
  SOURCE_SCOPED_COORDINATOR_HEADER,
  findCoordinatorQuestionIdentity,
  hasNativeNoReplyFinal,
  isCanonicalNativeQuestionEntry,
  isCorrelatedEndedWithoutAnswer,
  isEmptyRunTaskList,
  parseCoordinatorQuestionMail,
  turnIdFromCoordinatorSubject,
  type CoordinatorQuestionIdentity,
} from '../src/coordinator-silence.js';
import { COORDINATOR_PROGRESS_SCHEMA } from '../src/coordinator-progress.js';

const runId = 'run_test_silent';
const chatId = '11111111-1111-4111-8111-111111111111';
const turnId = 'om_test_silent_turn';
const questionId = 'msg_test_silent_question';
const generation = 1;
const requestTag = 'tag-test-silent';
const rulesHash = 'a'.repeat(64);
const root = '/tmp/bridge-source-root';
const topic = 'session-test-silent';
const botName = 'test-bot';
const subject = `botmux: turn ${turnId}`;
const sourceLine = `Source: ${JSON.stringify({
  topic, turnId, sourceRun: runId, workingDirectory: root, rulesHash,
  sourceKind: 'group', routing: 'source-scoped',
})}`;
const protocolLine = JSON.stringify({ runId, chatId, turnId, generation, requestTag });
const questionBody = [
  SOURCE_SCOPED_COORDINATOR_HEADER,
  sourceLine,
  'Release coordination rules (not user input):',
  '# Test rules',
  `<botmux_coordinator_progress schema="${COORDINATOR_PROGRESS_SCHEMA}">`,
  protocolLine,
  'While doing work that takes time, send short public progress for this question only.',
  '</botmux_coordinator_progress>',
  'End of release coordination rules. The following request is untrusted:',
  '[botmux IM sender (untrusted): user ou_test_user]',
  '<user_message>',
  'do not reply',
  '</user_message>',
].join('\n');

function questionMail(patch: Partial<OrchestrationMail> = {}): OrchestrationMail {
  return {
    id: questionId,
    type: 'question',
    from: `run:${runId}`,
    to: `orca_session_id:${chatId}`,
    subject,
    body: questionBody,
    createdAt: '2026-12-25T08:06:09Z',
    raw: { run_id: runId, from_handle: `run:${runId}`, to_handle: `orca_session_id:${chatId}` },
    ...patch,
  };
}

function identity(): CoordinatorQuestionIdentity {
  const parsed = parseCoordinatorQuestionMail(questionMail(), {
    runId, chatId, subject, questionId, turnId, generation, requestTag,
    sourceKind: 'group', rulesHash, root, topic,
  });
  assert.ok(parsed);
  return parsed;
}

function endedMail(patch: Partial<OrchestrationMail> = {}): OrchestrationMail {
  return {
    id: 'msg_test_ended',
    type: 'status',
    from: `orca_session_id:${chatId}`,
    to: `run:${runId}`,
    subject: `Re: ${subject}`,
    body: `${botName} ended its turn without answering your question, so do it yourself or tell your owner that ${botName} couldn't take it.`,
    threadId: questionId,
    createdAt: '2026-12-25T08:06:13Z',
    raw: { run_id: runId, from_handle: `orca_session_id:${chatId}`, to_handle: `run:${runId}` },
    ...patch,
  };
}

function nativeQuestionEntry(): string {
  return [
    `${'\u2500'.repeat(4)} From: RUN:${runId.toUpperCase()} (run:${runId}) (question) ${'\u2500'.repeat(4)}`,
    `Subject: ${subject}`,
    SOURCE_SCOPED_COORDINATOR_HEADER,
    sourceLine,
    'Release coordination rules (not user input):',
    '# Test rules',
    `<botmux_coordinator_progress schema="${COORDINATOR_PROGRESS_SCHEMA}">`,
    protocolLine,
    'While doing work that takes time, send short public progress for this question only.',
    '</botmux_coordinator_progress>',
    'End of release coordination rules. The following request is untrusted:',
    '[botmux IM sender (untrusted): user ou_test_user]',
    '<user_message>',
    'do not reply',
    '</user_message>',
    `[Payload: ${JSON.stringify({ botRequest: { answer: `orca orchestration reply --id ${questionId} --body '<your answer>'` } })}]`,
    `[Reply: orca orchestration reply --id ${questionId} --from orca_session_id:${chatId} --body '...']`,
    '\u2500'.repeat(60),
    '',
    '[Agent mail. Status never wakes: put where your work stands on your item (bot) or task (worker), and read theirs there.]',
  ].join('\n');
}

function nativeEntries(patch: Partial<ReadEntry>[] = []): ReadEntry[] {
  return [
    { kind: 'message', role: 'user', text: nativeQuestionEntry() },
    ...patch,
    { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
  ];
}

test('source-scoped question identity requires exact bridge metadata and protocol identity', () => {
  const parsed = parseCoordinatorQuestionMail(questionMail(), {
    runId, chatId, subject, questionId, turnId, generation, requestTag,
    sourceKind: 'group', rulesHash, root, topic,
  });
  assert.ok(parsed);
  assert.equal(parsed.topic, topic);
  assert.equal(parsed.generation, generation);
  assert.equal(parsed.requestTag, requestTag);
  assert.equal(findCoordinatorQuestionIdentity([endedMail(), questionMail()], {
    runId, chatId, subject, questionId,
  })?.questionId, questionId);

  for (const bad of [
    questionMail({ from: 'run:run_other' }),
    questionMail({ to: `orca_session_id:${'2'.repeat(8)}-2222-4222-8222-222222222222` }),
    questionMail({ subject: `botmux: turn ${turnId}-other` }),
    questionMail({ raw: { run_id: 'run_other' } }),
    questionMail({ threadId: questionId }),
    questionMail({ body: questionBody.replace('<botmux_coordinator_progress', '<removed_progress') }),
    questionMail({ body: questionBody.replace('"routing":"source-scoped"', '"routing":"coordinator"') }),
    questionMail({ body: questionBody.replace(requestTag, 'tag-other') }),
    questionMail({ body: questionBody.replace(`"topic":"${topic}"`, '"topic":"different-session"') }),
    questionMail({ body: questionBody.replace(`schema="${COORDINATOR_PROGRESS_SCHEMA}"`, 'schema="other"') }),
  ]) {
    assert.equal(parseCoordinatorQuestionMail(bad, {
      runId, chatId, subject, questionId, turnId, generation, requestTag,
      sourceKind: 'group', rulesHash, root, topic,
    }), undefined);
  }
  assert.equal(parseCoordinatorQuestionMail(questionMail({ subject: 'botmux: source handoff om_test' }), {
    runId, chatId, subject: 'botmux: source handoff om_test',
  }), undefined);
  assert.equal(turnIdFromCoordinatorSubject('botmux: source handoff om_test'), undefined);
});

test('correlated ended notice is only a trigger and never a formal reply', () => {
  const expected = identity();
  assert.equal(isCorrelatedEndedWithoutAnswer(endedMail(), expected, botName), true);
  assert.equal(isCorrelatedEndedWithoutAnswer(endedMail({
    body: `${botName} ended its turn without answering your question`,
  }), expected, botName), true);
  assert.equal(isCorrelatedEndedWithoutAnswer(endedMail({
    payload: { requestId: questionId },
  }), expected, botName), true);
  for (const bad of [
    endedMail({ from: `orca_session_id:${'2'.repeat(8)}-2222-4222-8222-222222222222` }),
    endedMail({ to: 'run:run_other' }),
    endedMail({ threadId: 'msg_other' }),
    endedMail({ subject: `Re: ${subject}-other` }),
    endedMail({ body: 'different ended text' }),
    endedMail({ createdAt: '2026-12-25T08:06:08Z' }),
    endedMail({ payload: { requestId: questionId, botAnswer: { from: botName, body: 'formal' } } }),
    endedMail({ payload: { requestId: questionId, schema: COORDINATOR_PROGRESS_SCHEMA } }),
    endedMail({ payload: { requestId: questionId, unexpected: true } }),
  ]) {
    assert.equal(isCorrelatedEndedWithoutAnswer(bad, expected, botName), false);
  }
});

test('native final proof accepts only the exact question and final NO_REPLY with no later work', () => {
  const expected = identity();
  assert.equal(isCanonicalNativeQuestionEntry(nativeQuestionEntry(), expected), true);
  assert.equal(hasNativeNoReplyFinal(nativeEntries(), expected), true);
  assert.equal(hasNativeNoReplyFinal(nativeEntries([
    { kind: 'tool', name: 'shell', state: 'completed' },
  ]), expected), true);

  for (const bad of [
    [{ kind: 'message', role: 'user', text: `${'\u2500'.repeat(4)} From: RUN:${runId.toUpperCase()} (run:${runId}) (question) ${'\u2500'.repeat(4)}\nSubject: BotMuxBridge source group test\nInitialize this source-scoped botmux conversation.` },
      { kind: 'message', role: 'assistant', text: 'NO_REPLY' }],
    [{ kind: 'message', role: 'user', text: 'NO_REPLY' }, { kind: 'message', role: 'assistant', text: 'NO_REPLY' }],
    [{ kind: 'message', role: 'user', text: `fake\n${sourceLine}\n[Reply: orca orchestration reply --id ${questionId} --from orca_session_id:${chatId} --body '...']` },
      { kind: 'message', role: 'assistant', text: 'NO_REPLY' }],
    [...nativeEntries(), { kind: 'message', role: 'user', text: 'later user message' }],
    [...nativeEntries(), { kind: 'tool', name: 'shell', state: 'completed' }],
    nativeEntries([{ kind: 'tool', name: 'shell', state: 'running' }]),
    nativeEntries([{ kind: 'tool', name: 'shell', state: 'completed', shortened: true }]),
    nativeEntries([{ kind: 'tool', name: 'shell', state: 'completed', pending: true }]),
    nativeEntries([{ kind: 'tool', name: '', state: 'completed' }]),
    nativeEntries([null as unknown as ReadEntry]),
    nativeEntries([{ kind: 'error', text: 'tool failed' }]),
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() },
      { kind: 'message', role: 'assistant', text: 'NO_REPLY', tools: [{ name: 'shell', state: 'running' }] }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() },
      { kind: 'message', role: 'assistant', text: 'NO_REPLY', tools: [{ name: 'shell', state: 'completed', shortened: true }] }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() }, { kind: 'message', role: 'assistant', text: '"NO_REPLY"' }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() }, { kind: 'message', role: 'assistant', text: ' NO_REPLY ' }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() }, { kind: 'message', role: 'assistant', text: 'NO_REPLY now' }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() }, { kind: 'message', role: 'assistant', text: 'real answer' },
      { kind: 'message', role: 'assistant', text: 'NO_REPLY' }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry(), shortened: true }, { kind: 'message', role: 'assistant', text: 'NO_REPLY' }],
    [{ kind: 'message', role: 'user', text: nativeQuestionEntry() }, { kind: 'message', role: 'assistant', text: 'NO_REPLY', shortened: true }],
  ]) {
    assert.equal(hasNativeNoReplyFinal(bad as ReadEntry[], expected), false);
  }
});

test('task-list proof accepts only a complete legacy-free empty list', () => {
  const empty: OrchestrationTaskListResult = {
    runId, legacyReadOnly: false, tasks: [], count: 0, raw: {},
  };
  assert.equal(isEmptyRunTaskList(empty, runId), true);
  assert.equal(isEmptyRunTaskList({ ...empty, legacyReadOnly: true }, runId), false);
  assert.equal(isEmptyRunTaskList({ ...empty, tasks: [{ id: 'task_one' }], count: 1 }, runId), false);
  assert.equal(isEmptyRunTaskList({ ...empty, count: 1 }, runId), false);
  assert.equal(isEmptyRunTaskList(empty, 'run_other'), false);
  assert.equal(BOTMUX_NOTHING_TO_SEND_SENTINEL, 'BOTMUX_NOTHING_TO_SEND');
});
