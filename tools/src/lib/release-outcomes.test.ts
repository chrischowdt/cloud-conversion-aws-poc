import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { AlertRow, CheckResult, PublishResult } from './alert-release.ts';
import { checkVerdict, publishRunSummary, withSessionPublishes } from './release-outcomes.ts';

const row = (objectId: string, state: AlertRow['state'], reason?: string): AlertRow => ({
  objectId,
  title: objectId,
  approval: { state: 'approved' } as AlertRow['approval'],
  state,
  settingsUrl: '',
  cardUrl: '',
  ...(reason ? { reason } : {}),
});
const recordedCheck: CheckResult = { result: 'recorded', gate: 'already published', reasons: [] };
const AT = new Date('2026-12-22T18:16:30Z');

describe('withSessionPublishes', () => {
  it('a row the server still calls ready shows Published once this page published it', () => {
    // BSY, 2026-12-22: the reload ran before Grail had the publish's events.
    const rows = withSessionPublishes([row('a', 'ready'), row('b', 'ready')], {}, { a: { result: 'published' } });
    assert.deepEqual(rows.map((r) => r.state), ['published', 'ready']);
  });

  it('a publish that found it already published, or a check that did, counts too', () => {
    const rows = withSessionPublishes([row('a', 'ready'), row('b', 'ready')], { b: recordedCheck }, { a: { result: 'recorded' } });
    assert.deepEqual(rows.map((r) => r.state), ['published', 'published']);
  });

  it('a skip, a failure or an error does not', () => {
    const rows = withSessionPublishes(
      [row('a', 'ready'), row('b', 'ready'), row('c', 'ready')],
      { c: { error: 'timeout' } },
      { a: { result: 'skipped', reason: 'drift' }, b: { result: 'failed', reason: '500' }, c: { error: 'boom' } },
    );
    assert.deepEqual(rows.map((r) => r.state), ['ready', 'ready', 'ready']);
  });

  it("any other state is the server's: it read the live alert after the publish", () => {
    const rows = withSessionPublishes([row('a', 'changed-by-owner', 'edited'), row('b', 'missing')], {}, { a: { result: 'published' }, b: { result: 'published' } });
    assert.deepEqual(rows.map((r) => [r.state, r.reason]), [['changed-by-owner', 'edited'], ['missing', undefined]]);
  });

  it('returns the same rows when nothing changes', () => {
    const rows = [row('a', 'ready')];
    assert.equal(withSessionPublishes(rows, {}, {}), rows);
  });
});

describe('publishRunSummary', () => {
  it('all published: success, the counts and the time', () => {
    const s = publishRunSummary([{ result: 'published' }, { result: 'recorded' }], 2, false, AT);
    assert.equal(s.variant, 'success');
    assert.equal(s.title, 'Publishing finished');
    assert.match(s.text, /^1 published, 1 already published \(18:16 UTC\)\./);
    assert.match(s.text, /Health lists them once Grail has the change/);
    assert.equal(s.published, 2);
  });

  it('some skipped or failed: warning, and where to read why', () => {
    const results: Array<PublishResult | { error: string }> = [{ result: 'published' }, { result: 'skipped', reason: 'drift' }, { result: 'failed', reason: '500' }, { error: 'x' }];
    const s = publishRunSummary(results, 4, false, AT);
    assert.equal(s.variant, 'warning');
    assert.match(s.text, /^1 published, 1 skipped, 2 failed \(18:16 UTC\)\./);
    assert.match(s.text, /The Publish column says why/);
  });

  it('none published: warning, no Health hint', () => {
    const s = publishRunSummary([{ result: 'skipped', reason: 'drift' }], 1, false, AT);
    assert.equal(s.variant, 'warning');
    assert.equal(s.published, 0);
    assert.doesNotMatch(s.text, /Health/);
  });

  it('stopped: critical, says the rest were not sent and why', () => {
    const s = publishRunSummary([{ result: 'published' }, { result: 'failed', reason: 'refused', stop: true }], 4, true, AT);
    assert.equal(s.variant, 'critical');
    assert.equal(s.title, 'Publishing stopped');
    assert.match(s.text, /^1 published, 1 failed, 2 not sent \(18:16 UTC\)\./);
    assert.match(s.text, /token was refused/);
  });
});

describe('checkVerdict', () => {
  const passed = (series: number | undefined, reasons: string[]): CheckResult =>
    ({ result: 'ready', reasons, ...(series !== undefined ? { series } : {}) }) as unknown as CheckResult;

  it('nothing to show before a check', () => {
    assert.equal(checkVerdict(undefined), undefined);
  });

  it('passes: green, the series count first, then the notes', () => {
    assert.deepEqual(checkVerdict(passed(0, ['waits 10 minutes for late data'])), {
      label: 'Passes',
      color: 'success',
      detail: ['0 series', 'waits 10 minutes for late data'],
    });
    assert.deepEqual(checkVerdict(passed(undefined, []))?.detail, []);
  });

  it('a gate stopped it: red, the gate and its reason first', () => {
    const r: CheckResult = { result: 'skipped', gate: 'over the series cap', reasons: ['12,000 series in 2 hours', 'more'] };
    assert.deepEqual(checkVerdict(r), { label: 'Does not pass', color: 'critical', detail: ['over the series cap: 12,000 series in 2 hours', 'more'] });
  });

  it('timed out: amber, not checked rather than failed', () => {
    const r: CheckResult = { result: 'skipped', gate: 'took too long', reasons: ['the check took longer than the app allows; try again'] };
    assert.deepEqual(checkVerdict(r), { label: 'Not checked', color: 'warning', detail: ['the check took longer than the app allows; try again'] });
  });

  it('the token was refused: red, stopped', () => {
    const r: CheckResult = { result: 'skipped', gate: 'not allowed', reasons: ['HTTP 403'], stop: true };
    assert.deepEqual(checkVerdict(r), { label: 'Stopped', color: 'critical', detail: ['not allowed: HTTP 403'] });
  });

  it('the function failed: red, with its error', () => {
    assert.deepEqual(checkVerdict({ error: 'network down' }), { label: 'Check failed', color: 'critical', detail: ['network down'] });
  });

  it('already published: neutral, nothing to do', () => {
    assert.deepEqual(checkVerdict(recordedCheck), { label: 'Already published', color: 'neutral', detail: [] });
  });
});
