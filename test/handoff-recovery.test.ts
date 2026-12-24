import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyHandoff } from '../src/state/handoff-recovery.js';
import type { SourceHandoffState } from '../src/state/store.js';

const h = (phase: SourceHandoffState['phase'], extra: Partial<SourceHandoffState> = {}): SourceHandoffState => ({
  targetChatId: '11111111-1111-4111-8111-111111111111',
  itemUid: '22222222-2222-4222-8222-222222222222',
  subject: 'botmux: source handoff t1',
  phase,
  ...extra,
});

test('classifier maps every handoff phase to one recovery decision', () => {
  assert.deepEqual(classifyHandoff(undefined), { delivery: 'none', replayable: false, blocksOtherTurn: false });
  assert.equal(classifyHandoff(h('prepared')).blocksOtherTurn, true);
  const sendingNoRetry = classifyHandoff(h('sending'));
  assert.equal(sendingNoRetry.delivery, 'send-uncertain');
  assert.equal(sendingNoRetry.replayable, false);
  assert.equal(sendingNoRetry.blocksOtherTurn, true);
  const sendingRetry = classifyHandoff(h('sending', { retryRequestId: 'send-abc' }));
  assert.equal(sendingRetry.replayable, true);
  assert.equal(sendingRetry.blocksOtherTurn, true);
  const waiting = classifyHandoff(h('waiting', { messageId: 'msg_1' }));
  assert.equal(waiting.delivery, 'delivered-waiting');
  assert.equal(waiting.blocksOtherTurn, true);
  const waitingNoMessage = classifyHandoff(h('waiting'));
  assert.equal(waitingNoMessage.delivery, 'send-uncertain');
  assert.equal(classifyHandoff(h('unresolved')).delivery, 'unresolved');
  assert.equal(classifyHandoff(h('unresolved')).blocksOtherTurn, true);
});
