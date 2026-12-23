import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicCoordinatorSummary, validCoordinatorDisplay } from '../src/coordinator-display.js';
import { turnCotEvent } from '../src/protocol/validate.js';

test('Item status text is a public display summary, not a fabricated tool entry', () => {
  const text = publicCoordinatorSummary('Item #1 · Deliverable · In progress\ne21: Completed a check\n');
  assert.equal(text, 'Item #1 · Deliverable · In progress\ne21: Completed a check');
  const entries = [{ kind: 'thinking' as const, id: `item-${'a'.repeat(32)}`, text: text! }];
  assert.equal(validCoordinatorDisplay(entries), true);
  assert.deepEqual(turnCotEvent('one', entries, 0), {
    protocol: 'botmux.remote-runner', version: 1, type: 'turn_cot', turnId: 'one', entries, dispatchAttempt: 0,
  });
});

test('public Item display refuses credentials, raw markup, control text and oversized summaries', () => {
  for (const unsafe of ['token=secret-value', 'Authorization: Bearer credential', '<at id="all">all</at>',
    '![image](url)', '\x1b[31mtrace', 'x'.repeat(1001), '-----BEGIN RSA PRIVATE KEY-----']) {
    assert.equal(publicCoordinatorSummary(unsafe), undefined);
  }
  const entry = { kind: 'thinking', id: `item-${'a'.repeat(32)}`, text: 'Public Item update' };
  assert.equal(validCoordinatorDisplay([entry, entry]), false);
  assert.equal(validCoordinatorDisplay([{ ...entry, private: 'must not cross the wire' }]), false);
  assert.equal(validCoordinatorDisplay([{ ...entry, text: 'token=private' }]), false);
  assert.equal(validCoordinatorDisplay([{ ...entry, kind: 'tool_call' }]), false);
});
