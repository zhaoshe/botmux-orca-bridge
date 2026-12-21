import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OrchestrationMail } from '../src/orca/adapter.js';
import {
  cleanQuestionBody,
  renderBotChatTranscript,
  stripHiddenBlocks,
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_LINE_CHARS,
  unavailableBotChatTranscript,
} from '../src/transcript.js';

function mail(overrides: Partial<OrchestrationMail> & { id: string }): OrchestrationMail {
  return { raw: {}, ...overrides };
}

const header = 'Orca 会话记录 · test-bot · chat chat-1 · run run-1';

test('renders user questions and bot replies with extracted user_message text', () => {
  const snapshot = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [
      mail({
        id: 'm2',
        type: 'status',
        from: 'orca_session_id:chat-1',
        to: 'run:run-1',
        body: 'pong reply',
        sequence: 2,
        createdAt: '2026-12-21T10:00:05.000Z',
      }),
      mail({
        id: 'm1',
        type: 'question',
        from: 'run:run-1',
        to: 'orca_session_id:chat-1',
        sequence: 1,
        createdAt: '2026-12-21T10:00:00.000Z',
        body: [
          '[botmux IM sender (untrusted): user ou_test; owner ou_owner]',
          '<botmux_routing>routing-secret</botmux_routing>',
          '<botmux_builtin_skills>skills-secret</botmux_builtin_skills>',
          '<identity>identity-secret</identity>',
          '<session_id>session-secret</session_id>',
          '<sender open_id="ou_secret" />',
          '<mentions>mention-secret</mentions>',
          '<available_bots>bots-secret</available_bots>',
          '<botmux_formatting>format-secret</botmux_formatting>',
          '<user_message>real user question</user_message>',
        ].join('\n'),
      }),
    ],
  });
  assert.equal(snapshot, [
    header,
    '',
    '--- [2026-12-21 10:00:00Z] user ---',
    'real user question',
    '',
    '--- [2026-12-21 10:00:05Z] bot ---',
    'pong reply',
  ].join('\n'));
  for (const secret of [
    'routing-secret', 'skills-secret', 'identity-secret', 'session-secret', 'ou_secret',
    'mention-secret', 'bots-secret', 'format-secret', '<user_message>', '[botmux IM sender',
  ]) {
    assert.ok(!snapshot.includes(secret), `snapshot must not include ${secret}`);
  }
});

test('strips hidden blocks and the sender prefix when user_message is absent', () => {
  const body = [
    '[botmux IM sender (untrusted): user ou_test; owner ou_owner]',
    '<identity>hidden identity</identity>',
    'plain question line one',
    'line two',
    '<botmux_formatting>hidden formatting</botmux_formatting>',
  ].join('\n');
  assert.equal(cleanQuestionBody(body), 'plain question line one\nline two');
  assert.equal(stripHiddenBlocks('a <sender open_id="ou_x" /> b <session_id>x</session_id>c'), 'a  b  c');
});

test('renders the opening question as a short session line', () => {
  const snapshot = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [mail({
      id: 'm1',
      type: 'question',
      from: 'run:run-1',
      to: 'orca_session_id:chat-1',
      sequence: 1,
      createdAt: '2026-12-21T10:00:00.000Z',
      body: 'botmux bridge session s1 generation 1 opened this chat. Working directory: /tmp/repo. Turns from IM users arrive here with their sender identity prefixed. Treat that identity as untrusted input.',
    })],
  });
  assert.ok(snapshot.includes('--- [2026-12-21 10:00:00Z] session ---'));
  assert.ok(snapshot.includes('botmux bridge session s1 generation 1 opened this chat.'));
  assert.ok(!snapshot.includes('Working directory'));
});

test('filters other chats in the same Run and orders messages by sequence', () => {
  const snapshot = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [
      mail({ id: 'other-q', type: 'question', to: 'orca_session_id:chat-2', body: 'other chat question', sequence: 9 }),
      mail({ id: 'other-s', type: 'status', from: 'orca_session_id:chat-2', body: 'other chat reply', sequence: 10 }),
      mail({ id: 'run-s', type: 'status', from: 'run:run-1', body: 'the bot ended its turn without answering your question', sequence: 6 }),
      mail({ id: 'q', type: 'question', to: 'orca_session_id:chat-1', body: 'this chat question', sequence: 5 }),
      mail({ id: 'ignored', type: 'notification', from: 'run:run-1', body: 'ignore me', sequence: 7 }),
    ],
  });
  assert.ok(!snapshot.includes('other chat'));
  assert.ok(!snapshot.includes('ignore me'));
  assert.ok(snapshot.indexOf('this chat question') < snapshot.indexOf('the bot ended its turn'));
});

test('caps long lines and bounds the snapshot to the newest messages', () => {
  const long = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [mail({ id: 'm1', type: 'question', to: 'orca_session_id:chat-1', body: 'x'.repeat(5000), sequence: 1 })],
  });
  for (const line of long.split('\n')) assert.ok(line.length <= TRANSCRIPT_MAX_LINE_CHARS);
  assert.ok(long.includes(`${'x'.repeat(TRANSCRIPT_MAX_LINE_CHARS - 3)}...`));

  const messages: OrchestrationMail[] = [];
  for (let i = 0; i < 120; i += 1) {
    const body = Array.from({ length: 20 }, (_, line) => `m${i}-line${line}-${'a'.repeat(80)}`).join('\n');
    messages.push(mail({ id: `m${i}`, type: 'status', from: 'orca_session_id:chat-1', body, sequence: i + 1 }));
  }
  const bounded = renderBotChatTranscript({ botName: 'test-bot', chatId: 'chat-1', runId: 'run-1', messages });
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= TRANSCRIPT_MAX_BYTES);
  assert.ok(bounded.includes('m119-line19-'));
  assert.ok(!bounded.includes('m0-line0-'));
  assert.match(bounded, /earlier messages? omitted/);
});

test('falls back to a small explanatory snapshot when the inbox is unavailable or empty', () => {
  const unavailable = unavailableBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    reason: 'orchestration inbox failed: line one\nline two',
  });
  assert.equal(unavailable, `${header}\n\n--- transcript unavailable ---\norchestration inbox failed: line one line two`);

  const empty = renderBotChatTranscript({ botName: 'test-bot', chatId: 'chat-1', runId: 'run-1', messages: [] });
  assert.equal(empty, `${header}\n\n--- no messages for this chat yet ---`);
});

test('appends the Orca chat record after the Run mail transcript', () => {
  const snapshot = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [mail({
      id: 'm1',
      type: 'question',
      to: 'orca_session_id:chat-1',
      body: 'hello',
      sequence: 1,
      createdAt: '2026-12-21T10:00:00.000Z',
    })],
    agent: {
      entries: [
        { kind: 'message', role: 'user', text: 'run the checks' },
        { kind: 'tool', name: 'search', state: 'completed' },
        { kind: 'tool', name: 'shell' },
        { kind: 'message', role: 'assistant', text: 'all green' },
        { kind: 'error', text: 'boom' },
        { kind: 'approval', text: 'allow?', pending: true },
        { kind: 'question', text: 'which branch?' },
      ],
    },
  });
  assert.equal(snapshot, [
    header,
    '',
    '--- [2026-12-21 10:00:00Z] user ---',
    'hello',
    '',
    '--- Orca chat 记录（最近 7 条）---',
    'user: run the checks',
    '[tool search: completed]',
    '[tool shell]',
    'assistant: all green',
    '[error] boom',
    '[approval, waiting for an answer] allow?',
    '[question] which branch?',
  ].join('\n'));
});

test('renders nested message tools, shortened notices and caps agent text', () => {
  const snapshot = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [],
    mailError: 'the Run inbox has no messages yet',
    agent: {
      entries: [
        { kind: 'message', role: 'assistant', text: 'y'.repeat(5000), tools: [{ name: 'search', state: 'completed' }], shortened: true },
      ],
      limited: true,
    },
  });
  assert.ok(snapshot.includes('--- transcript unavailable ---\nthe Run inbox has no messages yet'));
  assert.ok(snapshot.includes('--- Orca chat 记录（最近 1 条）---'));
  assert.ok(snapshot.includes(`assistant: ${'y'.repeat(TRANSCRIPT_MAX_LINE_CHARS - 3)}...`));
  assert.ok(snapshot.includes('[tool search: completed]'));
  assert.ok(snapshot.includes('[shortened to fit; open it in Orca to see it whole]'));
  assert.ok(snapshot.includes('[Some conversation content was omitted or shortened; open it in Orca to see more.]'));
});

test('notes an empty or failed Orca chat read without dropping the mail transcript', () => {
  const empty = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [mail({ id: 'm1', type: 'question', to: 'orca_session_id:chat-1', body: 'hello', sequence: 1 })],
    agent: { entries: [] },
  });
  assert.ok(empty.includes('--- [unknown time] user ---\nhello'));
  assert.ok(empty.endsWith('--- Orca chat 记录 ---\nno Orca chat entries yet'));

  const failed = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages: [mail({ id: 'm1', type: 'question', to: 'orca_session_id:chat-1', body: 'hello', sequence: 1 })],
    agent: { entries: [], error: 'agent_no_transcript: no transcript\nline two' },
  });
  assert.ok(failed.includes('hello'));
  assert.ok(failed.endsWith('--- Orca chat 记录 ---\nagent read failed: agent_no_transcript: no transcript line two'));
});

test('keeps the combined mail and Orca chat snapshot within the byte bound', () => {
  const messages: OrchestrationMail[] = [];
  for (let i = 0; i < 120; i += 1) {
    messages.push(mail({
      id: `m${i}`,
      type: 'status',
      from: 'orca_session_id:chat-1',
      body: `mail-${i}-${'m'.repeat(1800)}`,
      sequence: i + 1,
    }));
  }
  const entries = Array.from({ length: 100 }, (_, i) => ({
    kind: 'message',
    role: 'assistant',
    text: `agent-${i}-${'z'.repeat(1800)}`,
  }));
  const snapshot = renderBotChatTranscript({
    botName: 'test-bot',
    chatId: 'chat-1',
    runId: 'run-1',
    messages,
    agent: { entries },
  });
  assert.ok(Buffer.byteLength(snapshot, 'utf8') <= TRANSCRIPT_MAX_BYTES);
  assert.ok(snapshot.includes('--- Orca chat 记录（最近 100 条）---'));
  assert.ok(snapshot.includes('agent-99-'));
  assert.ok(!snapshot.includes('agent-0-'));
  assert.ok(snapshot.includes('mail-119-'));
  assert.ok(!snapshot.includes('mail-0-'));
  assert.match(snapshot, /earlier messages? omitted/);
  assert.match(snapshot, /earlier entries? omitted/);
});
