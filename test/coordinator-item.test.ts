import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COORDINATOR_ITEM_SCHEMA, ITEM_BIND_SUBJECT, ITEM_MILESTONE_PREFIX, bindingMatches,
  classifyRequestMilestone, findPriorRequestMilestone, formatCoordinatorItem, itemBindingFromMail, itemLabel,
  itemStateLabel, itemStatus, itemUpdates, parseItemSnapshot, readItemHistory, requestMilestoneEvent,
  validItemBinding, verifyItemOwner,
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
  // A public nextCursor must be a real event id.
  assert.equal(parseItemSnapshot({ ...base, nextCursor: 'e50' }).nextCursor, 'e50');
  assert.throws(() => parseItemSnapshot({ ...base, nextCursor: 'bad' }), /Item record/);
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
  assert.deepEqual(findPriorRequestMilestone(full([matching('e21')]), binding), { status: 'match', eventId: 'e21' });
  assert.deepEqual(findPriorRequestMilestone(full([matching('e19')]), binding), { status: 'match', eventId: 'e19' });
  assert.deepEqual(requestMilestoneEvent(matching('e21'), binding, owning), { eventId: 'e21', text: 'Completed one check\n' });
  // A complete well-formed envelope for another request, author or chat is
  // unrelated and never suppresses a valid new request.
  for (const fields of [
    { runId: 'run_two' }, { questionId: 'msg_two' }, { turnId: 'two' }, { requestTag: 'nonce-two' },
    { generation: 2 }, { botId: '44444444-4444-4444-8444-444444444445' },
    { itemUid: '33333333-3333-4333-8333-333333333334' },
  ]) assert.deepEqual(findPriorRequestMilestone(full([matching('e21', fields)]), binding), { status: 'none' });
  for (const actor of [
    { kind: 'user', botId, chatId: owning },
    { kind: 'bot', botId: '44444444-4444-4444-8444-444444444445', chatId: owning },
    { kind: 'bot', botId, chatId: 'some-other-chat' },
  ]) assert.deepEqual(findPriorRequestMilestone(full([matching('e21', {}, actor)]), binding), { status: 'none' });
  // Quoted/forged text and unidentifiable prose are never milestones.
  for (const text of [
    `quoted ${ITEM_MILESTONE_PREFIX}${JSON.stringify({ ...binding, text: 'x' })}`,
    `${ITEM_MILESTONE_PREFIX}not-json`,
    `${ITEM_MILESTONE_PREFIX}${JSON.stringify({ questionId: 'msg_other', text: 'other' })}`,
  ]) assert.deepEqual(findPriorRequestMilestone(full([{ id: 'e21', kind: 'commented',
    actor: { kind: 'bot', botId, chatId: owning }, data: { text } }]), binding), { status: 'none' });
  // A malformed/truncated bound-bot envelope that names this exact request is
  // uncertain evidence: fail closed instead of dispatching blind.
  for (const text of [
    `${ITEM_MILESTONE_PREFIX}${JSON.stringify({ ...binding, text: 'x'.repeat(241) })}`,
    `${ITEM_MILESTONE_PREFIX}{"runId":${JSON.stringify(binding.runId)},"questionId":${JSON.stringify(binding.questionId)},"turnId":${JSON.stringify(binding.turnId)},"text":"cut`,
    `${ITEM_MILESTONE_PREFIX}${JSON.stringify({ questionId: binding.questionId, text: 'missing identity' })}`,
    `${ITEM_MILESTONE_PREFIX}${JSON.stringify({ ...binding, runId: 'run_other', text: 'x'.repeat(241) })}`,
  ]) {
    const result = findPriorRequestMilestone(full([{ id: 'e21', kind: 'commented',
      actor: { kind: 'bot', botId, chatId: owning }, data: { text } }]), binding);
    assert.equal(result.status, 'uncertain');
    assert.equal(result.status === 'uncertain' && result.eventId, 'e21');
    assert.match(result.status === 'uncertain' ? result.reason : '', /incomplete|malformed|oversized/);
  }
  // A malformed envelope from an unrelated author never denies a valid request.
  assert.deepEqual(findPriorRequestMilestone(full([{ id: 'e21', kind: 'commented',
    actor: { kind: 'user', botId, chatId: owning }, data: { text: `${ITEM_MILESTONE_PREFIX}{"questionId":${JSON.stringify(binding.questionId)}` } }]), binding),
    { status: 'none' });
  // Incomplete/untrusted history fails closed instead of dispatching blind.
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [matching('e21')] }, binding), /creation event/);
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [{ id: 'e10', kind: 'made' }],
    lastEventId: 'e11' }, binding), /latest public event/);
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [{ id: 'e10', kind: 'made' }],
    nextCursor: 'e10' }, binding), /not complete/);
  // A complete empty history with no reported latest event is valid.
  assert.deepEqual(findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [] }, binding), { status: 'none' });
  assert.throws(() => findPriorRequestMilestone({ ...snapshot, chatId: owning, events: [], lastEventId: 'e1' }, binding),
    /no history/);
});

test('Item instructions scope the bind-only cross-chat path to source-scoped mode', () => {
  const protocol = { runId: 'run_one', chatId: 'shared', turnId: 'one', requestTag: 'nonce-one', generation: 1 };
  const scoped = formatCoordinatorItem(protocol, 'test-bot', { sourceScoped: true });
  assert.match(scoped, /send ONLY this bind/);
  assert.match(scoped, /do not send a native chat-to-chat handoff/);
  assert.match(scoped, /do not write milestones on the Item yourself/);
  assert.match(scoped, /do not send your own final reply to the original question/);
  assert.match(scoped, /refuses a duplicate dispatch/);
  assert.match(scoped, /When this conversation owns the Item/);
  assert.match(scoped, /when another conversation owns it, do not send your own final/);
  assert.doesNotMatch(scoped, /Still send exactly one native formal reply to the original question/);
  // Coordinator mode keeps its original native handoff/reply rules and never
  // mentions a source handoff the coordinator bridge does not send.
  const coordinator = formatCoordinatorItem(protocol, 'test-bot');
  assert.doesNotMatch(coordinator, /botmux_source_handoff|send ONLY this bind|refuses a duplicate dispatch/);
  assert.match(coordinator, /Then record short milestones on that same actual Item/);
  assert.match(coordinator, /Still send exactly one native formal reply to the original question\./);
});

function pageSnapshot(events: ItemEvent[], extra: Partial<ItemSnapshot> = {}): ItemSnapshot {
  return { ...snapshot, chatId: 'another-responsible-chat', events, ...extra };
}

test('the paginated Item history reader follows the real 50-event page contract', async () => {
  const owning = 'another-responsible-chat';
  const allEvents = (count: number): ItemEvent[] => Array.from({ length: count }, (_, index) =>
    index === 0 ? { id: 'e1', kind: 'made' } : { id: `e${index + 1}`, kind: 'commented', data: { text: `old ${index + 1}` } });
  const paginate = (events: ItemEvent[], pageSize = 50) => {
    const reads: Array<string | undefined> = [];
    const reader = async (after: string | undefined): Promise<ItemSnapshot> => {
      reads.push(after);
      const filtered = after === undefined ? events : events.filter((e) => BigInt(e.id.slice(1)) > BigInt(after.slice(1)));
      const page = filtered.slice(0, pageSize);
      const next = filtered.length > pageSize ? page[page.length - 1]!.id : undefined;
      return pageSnapshot(page, {
        ...(events.length ? { lastEventId: events[events.length - 1]!.id } : {}),
        ...(next ? { nextCursor: next } : {}),
      });
    };
    return { reader, reads };
  };
  for (const count of [0, 1, 49, 50, 51, 60, 137]) {
    const { reader } = paginate(allEvents(count));
    const snapshotRead = await readItemHistory(reader, binding);
    assert.equal(snapshotRead.events.length, count, `event count ${count}`);
    assert.equal(snapshotRead.nextCursor, undefined);
    assert.equal(snapshotRead.events[0]?.kind, count === 0 ? undefined : 'made');
  }
  // Page 2+ is read and scanned for a same-request milestone.
  const withPage2Milestone = allEvents(60);
  withPage2Milestone[55] = milestone('e56', { text: 'PAGE_TWO_PASS' });
  const { reader, reads } = paginate(withPage2Milestone);
  const history = await readItemHistory(reader, binding);
  assert.equal(history.events.length, 60);
  assert.deepEqual(reads, [undefined, 'e50']);
  assert.deepEqual(findPriorRequestMilestone(history, binding), { status: 'match', eventId: 'e56' });
  // Unrelated long history still allows a valid handoff.
  const unrelated = await readItemHistory(paginate(allEvents(137)).reader, binding);
  assert.deepEqual(findPriorRequestMilestone(unrelated, binding), { status: 'none' });
  // An after-cursor progress read pages through only newer events.
  const afterCursor = await readItemHistory(paginate(allEvents(60)).reader, binding, { after: 'e50' });
  assert.deepEqual(afterCursor.events.map((e) => e.id), Array.from({ length: 10 }, (_, i) => `e${51 + i}`));
});

test('the paginated Item history reader rejects incomplete, repeated or inconsistent pages', async () => {
  const owning = 'another-responsible-chat';
  const events = (count: number): ItemEvent[] => Array.from({ length: count }, (_, index) =>
    index === 0 ? { id: 'e1', kind: 'made' } : { id: `e${index + 1}`, kind: 'commented' });
  const readerFrom = (pages: ItemSnapshot[]) => {
    let index = 0;
    return async () => pages[Math.min(index++, pages.length - 1)]!;
  };
  // Non-advancing cursor (page 2 repeats page 1's cursor).
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
  ]), binding), /nextCursor did not advance|repeated an event|at or before its cursor/);
  // Invalid cursor.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'bad' }),
  ]), binding), /nextCursor|cursor/);
  // Cursor not matching the last returned event (gap).
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e40' }),
  ]), binding), /last event returned/);
  // Duplicate events across pages.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
    pageSnapshot([...events(50).slice(45), ...events(60).slice(50)], { lastEventId: 'e60' }),
  ]), binding), /at or before its cursor|repeated an event|ascending/);
  // Ownership change across pages.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
    pageSnapshot(events(60).slice(50), { chatId: 'other-chat', lastEventId: 'e60' }),
  ]), binding), /responsible conversation/);
  // Missing creation event on a full read (sliding window).
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(60).slice(50), { lastEventId: 'e60' }),
  ]), binding), /creation event/);
  // Reported latest event not reached.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e99', nextCursor: 'e50' }),
    pageSnapshot(events(60).slice(50), { lastEventId: 'e99' }),
  ]), binding), /latest event/);
  // Unreadable page propagates as read_failed.
  await assert.rejects(readItemHistory(async () => {
    throw new Error('orchestration unavailable');
  }, binding), /orchestration unavailable/);
});

test('the paginated Item history reader enforces monotonic latest-event metadata', async () => {
  const events = (count: number): ItemEvent[] => Array.from({ length: count }, (_, index) =>
    index === 0 ? { id: 'e1', kind: 'made' } : { id: `e${index + 1}`, kind: 'commented' });
  const readerFrom = (pages: ItemSnapshot[]) => {
    let index = 0;
    return async () => pages[Math.min(index++, pages.length - 1)]!;
  };
  // An earlier page claims a latest event the final history never reaches.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e999', nextCursor: 'e50' }),
    pageSnapshot(events(60).slice(50), { lastEventId: 'e60' }),
  ]), binding), /decreasing latest event/);
  // A later page drops the required latest-event metadata.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
    pageSnapshot(events(60).slice(50)),
  ]), binding), /dropped its reported latest event/);
  // An empty final page after nextCursor without lastEventId.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
    pageSnapshot([]),
  ]), binding), /dropped its reported latest event/);
  // A final empty page whose latest is ahead of the cursor hides later events.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e60', nextCursor: 'e50' }),
    pageSnapshot([], { lastEventId: 'e60' }),
  ]), binding), /latest event/);
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot([], { lastEventId: 'e60' }),
  ]), binding, { after: 'e50' }), /not in its history/);
  // A real history that never reports its latest event fails closed.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(10)),
  ]), binding), /does not report its latest event/);
  // Numeric (not lexicographic) event ordering: e9 < e10 is a decrease.
  await assert.rejects(readItemHistory(readerFrom([
    pageSnapshot(events(10), { lastEventId: 'e10', nextCursor: 'e10' }),
    pageSnapshot([], { lastEventId: 'e9' }),
  ]), binding), /decreasing latest event/);
  // Consistent growth during the read is valid when fully reached.
  const grown = await readItemHistory(readerFrom([
    pageSnapshot(events(50), { lastEventId: 'e50', nextCursor: 'e50' }),
    pageSnapshot(events(60).slice(50), { lastEventId: 'e60' }),
  ]), binding);
  assert.equal(grown.events.length, 60);
  assert.equal(grown.lastEventId, 'e60');
  // A valid empty after-watermark read stays complete.
  const after = await readItemHistory(readerFrom([
    pageSnapshot([], { lastEventId: 'e60' }),
  ]), binding, { after: 'e60' });
  assert.deepEqual(after.events, []);
  // A genuine first empty read without metadata is still complete.
  const empty = await readItemHistory(readerFrom([pageSnapshot([])]), binding);
  assert.deepEqual(empty.events, []);
});
