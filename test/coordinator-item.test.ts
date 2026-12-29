import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COORDINATOR_ITEM_SCHEMA, ITEM_BIND_SUBJECT, ITEM_MILESTONE_PREFIX, bindingMatches,
  findPriorRequestMilestone, formatCoordinatorItem, itemBindingFromMail, itemLabel, itemStateLabel, itemStatus,
  itemUpdates, parseItemSnapshot, requestMilestoneEvent, validItemBinding, verifyItemOwner,
  type CoordinatorItemBinding, type ItemEvent, type ItemSnapshot,
} from '../src/coordinator-item.js';
import type { OrchestrationMail } from '../src/orca/adapter.js';

const itemUid = '33333333-3333-4333-8333-333333333333';
const botId = '44444444-4444-4444-8444-444444444444';
const expected = { runId: 'run_one', chatId: 'shared', turnId: 'one', requestTag: 'nonce-one', generation: 1 };
const binding: CoordinatorItemBinding = { ...expected, questionId: 'msg_one', botName: 'test-bot', botId,
  itemUid, bindingMessageId: 'bind_one', afterEventId: 'e20' };
const mail: OrchestrationMail = {
  id: 'bind_one', type: 'status', subject: ITEM_BIND_SUBJECT, from: 'orca_session_id:shared',
  to: 'run:run_one', threadId: 'msg_one', raw: { run_id: 'run_one' },
  payload: { schema: COORDINATOR_ITEM_SCHEMA, kind: 'bind', ...binding },
};
const snapshot: ItemSnapshot = { uid: itemUid, botId, botName: 'test-bot', title: 'Deliverable', number: 1,
  status: 'in_progress', events: [{ id: 'e20', kind: 'made' }] };
const milestone = (id: string, fields: Record<string, unknown> = {}): ItemEvent => ({
  id, kind: 'commented', actor: { kind: 'bot', botId },
  data: { text: ITEM_MILESTONE_PREFIX + JSON.stringify({ ...binding, text: 'Completed one check', ...fields }) },
});

test('Item binding requires exact source channel, stable UID, Bot, generation and nonce', () => {
  assert.deepEqual(itemBindingFromMail([mail], expected, 'msg_one', 'test-bot'), binding);
  const wrong: OrchestrationMail[] = [
    { ...mail, raw: { run_id: 'run_two' } }, { ...mail, raw: {} }, { ...mail, to: 'run:run_two' },
    { ...mail, from: 'orca_session_id:other' }, { ...mail, type: 'question' },
    { ...mail, threadId: 'msg_two' }, { ...mail, threadId: '' },
    ...[
      { turnId: 'two' }, { requestTag: 'nonce-two' }, { generation: 2 }, { runId: 'run_two' },
      { botName: 'other-bot' }, { itemUid: '1' }, { botId: 'other' }, { questionId: 'msg_two' },
      { afterEventId: '' }, { afterEventId: 'e0' }, { botAnswer: {} },
    ].map((patch) => ({ ...mail, payload: { ...mail.payload, ...patch } })),
  ];
  assert.equal(itemBindingFromMail(wrong, expected, 'msg_one', 'test-bot'), undefined);
  assert.throws(() => itemBindingFromMail([mail, { ...mail, id: 'bind_two', payload: {
    ...mail.payload, itemUid: '55555555-5555-4555-8555-555555555555',
  } }], expected, 'msg_one', 'test-bot'));
  assert.equal(bindingMatches(binding, expected, 'msg_one', 'test-bot'), true);
  assert.equal(bindingMatches(binding, { ...expected, requestTag: 'changed' }, 'msg_one', 'test-bot'), false);
});

test('public Item owner and UID are verified without requiring the same responsible chat', () => {
  const raw = { item: { uid: itemUid, number: 1, title: 'Deliverable', status: 'in_progress',
    owner: { name: 'test-bot', botId }, chat: { id: 'another-responsible-chat' } }, events: snapshot.events };
  assert.deepEqual(parseItemSnapshot(raw), snapshot);
  verifyItemOwner(snapshot, binding);
  for (const wrong of [{ ...snapshot, uid: 'other' }, { ...snapshot, botId: 'other' }, { ...snapshot, botName: 'other' }]) {
    assert.throws(() => verifyItemOwner(wrong, binding));
  }
  for (const patch of [
    { events: undefined }, { events: [{ kind: 'made' }] }, { events: [{ id: 'bad', kind: 'made' }] },
    { events: [...snapshot.events, ...snapshot.events] }, { item: { ...raw.item, uid: '1' } },
    { item: { ...raw.item, owner: null } }, { item: { ...raw.item, status: 'unknown' } },
  ]) assert.throws(() => parseItemSnapshot({ ...raw, ...patch }));
});

test('Item events emit only explicit source-authorized public milestones and dedupe by cursor, not text', () => {
  const privateComment = { id: 'e21', kind: 'commented', data: { text: 'PRIVATE_ANALYSIS '.repeat(500) } };
  const wrong: ItemEvent[] = [
    milestone('e22', { questionId: 'other' }), milestone('e23', { requestTag: 'other' }),
    milestone('e24', { runId: 'other' }), milestone('e25', { turnId: 'other' }),
    milestone('e26', { generation: 2 }), milestone('e27', { itemUid: 'other' }), milestone('e28', { botId: 'other' }),
    milestone('e29', { text: 'x'.repeat(241) }), milestone('e30', { text: 'raw\ncommand' }),
    { ...milestone('e31'), actor: { kind: 'user', botId } },
    { ...milestone('e32'), actor: { kind: 'bot', botId: 'other' } },
  ];
  const events = [...snapshot.events, privateComment, ...wrong, milestone('e33'), milestone('e34')];
  const first = itemUpdates({ ...snapshot, events }, binding, true);
  assert.equal(first.cursor, 'e34');
  assert.deepEqual(first.milestones, [
    { eventId: 'e33', text: 'Completed one check\n' },
    { eventId: 'e34', text: 'Completed one check\n' },
  ]);
  assert.deepEqual(itemUpdates({ ...snapshot, events }, { ...binding, afterEventId: first.cursor }, false),
    { cursor: 'e34', milestones: [] });
  assert.deepEqual(itemUpdates({ ...snapshot, events: [milestone('e35')] }, { ...binding, afterEventId: 'e34' }, false),
    { cursor: 'e35', milestones: [{ eventId: 'e35', text: 'Completed one check\n' }] });
});

test('missing initial cursor fails closed; empty/sliding incremental history never replays older records', () => {
  assert.throws(() => itemUpdates({ ...snapshot, events: [] }, binding, true));
  assert.throws(() => itemUpdates({ ...snapshot, events: [milestone('e21')] }, binding, true));
  assert.deepEqual(itemUpdates({ ...snapshot, events: [] }, binding, false), { cursor: 'e20', milestones: [] });
  assert.deepEqual(itemUpdates({ ...snapshot, events: [milestone('e19')] }, binding, false), { cursor: 'e20', milestones: [] });
  assert.equal(validItemBinding({ ...binding, afterEventId: '' }), false);
  assert.equal(validItemBinding({ ...binding, reportedState: 'raw private content' }), false);
  assert.equal(itemLabel({ ...snapshot, title: 'private\ntrace', status: 'needs_you' }), '事项 1 · （标题已省略）');
});

test('Item formatting uses Chinese labels, keeps event IDs internal and preserves milestone API names', () => {
  assert.equal(itemLabel(snapshot), '事项 1 · Deliverable');
  assert.equal(itemStateLabel(snapshot), 'Item #1 · Deliverable · In progress', 'persisted status digest is unchanged');
  for (const [status, text] of [
    ['planned', '待开始'], ['in_progress', '处理中'], ['waiting', '等待中'],
    ['needs_you', '待你确认'], ['done', '已完成'], ['cancelled', '已取消'],
  ]) assert.equal(itemStatus({ ...snapshot, status: status! }), text);
  const text = '已核对 onTurn、StateStore.load 和 ORCA_BRIDGE_BOT，不改 API 名称';
  assert.deepEqual(itemUpdates({ ...snapshot, events: [...snapshot.events, milestone('e106', { text })] }, binding, true),
    { cursor: 'e106', milestones: [{ eventId: 'e106', text: `${text}\n` }] });
});

test('Item parsing accepts the real Orca contract: canceled, null owner name, 1000 links and unknown links', () => {
  const base = { item: { uid: itemUid, number: 1, title: 'Deliverable', status: 'in_progress',
    owner: { name: 'test-bot', botId }, chat: { id: 'another-responsible-chat' } }, events: snapshot.events };
  // Orca spells the terminal state "canceled"; the bridge displays the same Chinese label.
  const canceled = parseItemSnapshot({ ...base, item: { ...base.item, status: 'canceled' } });
  assert.equal(canceled.status, 'canceled');
  assert.equal(itemStatus(canceled), '已取消');
  assert.match(itemStateLabel(canceled), /Cancelled$/);
  // owner.name is nullable; ownership is verified by botId.
  const nullName = parseItemSnapshot({ ...base, item: { ...base.item, owner: { name: null, botId } } });
  assert.equal(nullName.botName, undefined);
  assert.equal(nullName.botId, botId);
  verifyItemOwner(nullName, binding);
  // Missing links is unknown, not "no executors"; an explicit empty array is "none".
  assert.equal(parseItemSnapshot(base).links, undefined);
  assert.deepEqual(parseItemSnapshot({ ...base, item: { ...base.item, links: [] } }).links, []);
  // Orca allows up to 1000 links on one Item.
  const links = Array.from({ length: 1000 }, (_, index) => ({ kind: 'dispatch', ref: `ctx_${index}` }));
  assert.equal(parseItemSnapshot({ ...base, item: { ...base.item, links } }).links?.length, 1000);
  assert.throws(() => parseItemSnapshot({ ...base, item: { ...base.item, links: [...links, { kind: 'dispatch', ref: 'ctx_extra' }] } }),
    /Item record/);
  for (const bad of [[{ kind: '', ref: 'ctx' }], [{ kind: 'dispatch', ref: '' }], [{ kind: 'dispatch' }], [null]]) {
    assert.throws(() => parseItemSnapshot({ ...base, item: { ...base.item, links: bad } }), /Item record/);
  }
  // An optional public lastEventId must be a real event id; it is kept for the
  // duplicate-dispatch completeness check.
  assert.equal(parseItemSnapshot({ ...base, item: { ...base.item, lastEventId: 'e20' }, events: snapshot.events }).lastEventId, 'e20');
  assert.throws(() => parseItemSnapshot({ ...base, item: { ...base.item, lastEventId: 'bad' } }), /Item record/);
});

test('duplicate-dispatch fence matches only an exact same-request milestone with complete history', () => {
  const owning = 'another-responsible-chat';
  const full = (events: ItemEvent[], extra: Partial<ItemSnapshot> = {}): ItemSnapshot => ({
    ...snapshot, chatId: owning, events: [{ id: 'e10', kind: 'made' }, ...events], ...extra,
  });
  const matching = (id = 'e21', fields: Record<string, unknown> = {},
    actor: ItemEvent['actor'] = { kind: 'bot', botId, chatId: owning }): ItemEvent =>
    ({ ...milestone(id, fields), actor });
  // Exact same-request milestone, at/before or after the bind cursor, is a prior pass.
  assert.deepEqual(findPriorRequestMilestone(full([matching('e21')]), binding), { eventId: 'e21' });
  assert.deepEqual(findPriorRequestMilestone(full([matching('e19')]), binding), { eventId: 'e19' });
  assert.deepEqual(requestMilestoneEvent(matching('e21'), binding, owning), { eventId: 'e21', text: 'Completed one check\n' });
  // Every identity field, the bound Bot author and the owning chat are required.
  for (const fields of [
    { runId: 'run_two' }, { questionId: 'msg_two' }, { turnId: 'two' }, { requestTag: 'nonce-two' },
    { generation: 2 }, { botId: '44444444-4444-4444-8444-444444444445' },
    { itemUid: '33333333-3333-4333-8333-333333333334' },
  ]) assert.equal(findPriorRequestMilestone(full([matching('e21', fields)]), binding), undefined);
  for (const actor of [
    { kind: 'user', botId, chatId: owning },
    { kind: 'bot', botId: '44444444-4444-4444-8444-444444444445', chatId: owning },
    { kind: 'bot', botId, chatId: 'some-other-chat' },
  ]) assert.equal(findPriorRequestMilestone(full([matching('e21', {}, actor)]), binding), undefined);
  // Quoted/forged text and malformed or oversized envelopes are never milestones.
  for (const text of [
    `quoted ${ITEM_MILESTONE_PREFIX}${JSON.stringify({ ...binding, text: 'x' })}`,
    `${ITEM_MILESTONE_PREFIX}not-json`,
    `${ITEM_MILESTONE_PREFIX}${JSON.stringify({ ...binding, text: 'x'.repeat(241) })}`,
  ]) assert.equal(findPriorRequestMilestone(full([{ id: 'e21', kind: 'commented',
    actor: { kind: 'bot', botId, chatId: owning }, data: { text } }]), binding), undefined);
  // Incomplete/untrusted history fails closed instead of dispatching blind.
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [matching('e21')] }, binding), /creation event/);
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [{ id: 'e10', kind: 'made' }],
    lastEventId: 'e11' }, binding), /latest public event/);
  const many: ItemEvent[] = Array.from({ length: 256 }, (_, index) => ({ id: `e${index + 1}`, kind: 'made' }));
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: many }, binding), /truncated/);
});

test('Item instructions send only the bind for another owning chat and forbid native handoff or own final', () => {
  const text = formatCoordinatorItem({ runId: 'run_one', chatId: 'shared', turnId: 'one', requestTag: 'nonce-one', generation: 1 }, 'test-bot');
  assert.match(text, /send ONLY this bind/);
  assert.match(text, /do not send a native chat-to-chat handoff/);
  assert.match(text, /do not write milestones on the Item yourself/);
  assert.match(text, /do not send your own final reply to the original question/);
  assert.match(text, /refuses a duplicate dispatch/);
});
