import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fakeOrca = fileURLToPath(new URL('../../test/fixtures/fake-orca/orca.mjs', import.meta.url));
const itemUid = '33333333-3333-4333-8333-333333333333';
const botId = '44444444-4444-4444-8444-444444444444';
const chatId = '55555555-5555-4555-8555-555555555555';

function makeWorld(pending: Record<string, unknown>, runId = 'r1'): { dir: string; world: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fake-orca-gates-'));
  const world = join(dir, 'world.json');
  writeFileSync(world, JSON.stringify({
    calls: [],
    runs: [{ id: runId }],
    botChats: [],
    orchestrationMessages: [],
    items: [{
      uid: itemUid, number: 1, owner: { botId, name: 'test-bot' }, title: 'Public deliverable',
      status: 'in_progress', chat: { id: chatId }, links: [], events: [{ id: 'e1', kind: 'made', data: {} }],
    }],
    pendingBotReplies: [pending],
    pendingItemEvents: [],
  }));
  return { dir, world };
}

function run(world: string, args: string[], reader: Record<string, string> = {}): void {
  execFileSync(process.execPath, [fakeOrca, ...args, '--json'], {
    env: { ...process.env, FAKE_ORCA_WORLD: world, ...reader },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readWorld(world: string): Record<string, any> {
  return JSON.parse(readFileSync(world, 'utf8')) as Record<string, any>;
}

function pendingReply(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chatId,
    deliverAt: 0,
    updateChat: false,
    message: {
      id: 'msg_reply', type: 'status', from: `orca_session_id:${chatId}`, to: 'run:r1',
      subject: 'Re: q1', body: 'OWNER_REPLY', payload: { requestId: 'q1' }, run_id: 'r1',
      thread_id: 'q1', handled: false,
    },
    ...extra,
  };
}

test('shared-Item read-count gate ignores unrelated readers and releases only for the original question/run', () => {
  const { world } = makeWorld(pendingReply({ holdUntilItemReads: true, requiredItemReads: 2, itemReadUid: itemUid }));
  for (let i = 0; i < 2; i += 1) {
    run(world, ['bot', 'item', 'show', itemUid], {
      ORCA_FAKE_READER_THREAD_ID: 'other-question', ORCA_FAKE_READER_RUN_ID: 'other-run',
    });
  }
  run(world, ['orchestration', 'inbox', '--run', 'r1']);
  let state = readWorld(world);
  assert.equal(state.pendingBotReplies.length, 1, 'unrelated readers cannot satisfy the held final');
  assert.equal(state.orchestrationMessages.length, 0);

  for (let i = 0; i < 2; i += 1) {
    run(world, ['bot', 'item', 'show', itemUid], {
      ORCA_FAKE_READER_THREAD_ID: 'q1', ORCA_FAKE_READER_RUN_ID: 'r1',
    });
  }
  run(world, ['orchestration', 'inbox', '--run', 'r1']);
  state = readWorld(world);
  assert.equal(state.pendingBotReplies.length, 0);
  assert.deepEqual(state.orchestrationMessages.map((message: { body: string }) => message.body), ['OWNER_REPLY']);
});

test('shared-Item single-read gate is reader-correlated and preserves its fence call', () => {
  const { world } = makeWorld(pendingReply({ holdUntilItemRead: itemUid }));
  run(world, ['bot', 'item', 'show', itemUid], {
    ORCA_FAKE_READER_THREAD_ID: 'other-question', ORCA_FAKE_READER_RUN_ID: 'other-run',
  });
  let state = readWorld(world);
  assert.equal(state.pendingBotReplies[0].itemReadCall, undefined);

  run(world, ['bot', 'item', 'show', itemUid], {
    ORCA_FAKE_READER_THREAD_ID: 'q1', ORCA_FAKE_READER_RUN_ID: 'r1',
  });
  state = readWorld(world);
  assert.equal(typeof state.pendingBotReplies[0].itemReadCall, 'number');
  const readCall = state.pendingBotReplies[0].itemReadCall;
  run(world, ['orchestration', 'inbox', '--run', 'r1']);
  state = readWorld(world);
  assert.equal(state.pendingBotReplies.length, 1, 'one fence call is not enough');
  assert.equal(state.pendingBotReplies[0].itemReadCall, readCall);
  run(world, ['orchestration', 'inbox', '--run', 'r1']);
  state = readWorld(world);
  assert.equal(state.pendingBotReplies.length, 0);
  assert.equal(state.orchestrationMessages[0].body, 'OWNER_REPLY');
});
