import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  RELEASE_PROVIDER,
  latestOwners,
  ownerText,
  parseReleaseRecords,
  releaseLogQuery,
  sheetUpdatesFrom,
  toBizEvent,
  toOwnerBizEvent,
  type OwnerEntry,
  type ReleaseEntry,
} from './release-log.ts';
import { BizEventsApiError, BizEventsClient } from '../dynatrace/bizevents.ts';

// The release app's log: one business event per action, read back by DQL for
// the app's batch states and by reconcile-alert-releases for the sheet.

const entry = (action: ReleaseEntry['action'], at: string, extra: Partial<ReleaseEntry> = {}): ReleaseEntry => ({
  action,
  at,
  tenant: 'nic55601',
  batch: 'batch-07',
  objectId: 'obj-1',
  title: 'Queue backlog',
  operatorId: 'u-1',
  operatorName: 'Sam Operator',
  appVersion: '0.1.0',
  ...extra,
});

describe('release log', () => {
  it('toBizEvent and parseReleaseRecords round trip', () => {
    const e = entry('published', '2026-11-24T10:00:00.000Z', { queryHash: '0123456789abcdef', reason: 'ok' });
    const ev = toBizEvent(e);
    assert.equal(ev['event.provider'], RELEASE_PROVIDER);
    assert.equal(ev['event.type'], 'published');
    assert.equal(ev['cct.object_id'], 'obj-1');
    assert.equal(ev['cct.operator.name'], 'Sam Operator');
    assert.equal(ev['timestamp'], '2026-11-24T10:00:00.000Z');
    assert.deepEqual(parseReleaseRecords([ev]), [e]);
  });

  it('releaseLogQuery filters by batch and ids', () => {
    const q = releaseLogQuery({ sinceIso: '2026-11-24T00:00:00Z', batch: 'batch-07', objectIds: ['obj-1', 'obj-2'] });
    assert.match(q, /^fetch bizevents, from:"2026-11-24T00:00:00.000Z"/);
    assert.match(q, /event\.provider == "cct\.alert-release"/);
    assert.match(q, /cct\.batch == "batch-07"/);
    assert.match(q, /in\(cct\.object_id, array\("obj-1", "obj-2"\)\)/);
    assert.match(q, /sort timestamp asc$/);
  });

  it('releaseLogQuery rejects a bad batch name or id', () => {
    assert.throws(() => releaseLogQuery({ sinceIso: '2026-11-24T00:00:00Z', batch: 'batch-07"' }), /batch/);
    assert.throws(() => releaseLogQuery({ sinceIso: '2026-11-24T00:00:00Z', objectIds: ['a b'] }), /object id/);
  });
});

describe('batch owner entries', () => {
  const owner = (batch: string, text: string, at: string, by = 'Sam Operator'): OwnerEntry => ({
    at,
    tenant: 'nic55601',
    batch,
    owner: text,
    operatorId: 'u-1',
    operatorName: by,
    appVersion: '0.1.1',
  });

  it('toOwnerBizEvent writes a batch-owner event of the release log', () => {
    const ev = toOwnerBizEvent(owner('batch-07', 'Ana (NOC east)', '2026-12-01T10:00:00.000Z'));
    assert.equal(ev['event.provider'], RELEASE_PROVIDER);
    assert.equal(ev['event.type'], 'batch-owner');
    assert.equal(ev['cct.batch'], 'batch-07');
    assert.equal(ev['cct.owner'], 'Ana (NOC east)');
    assert.equal(ev['cct.operator.name'], 'Sam Operator');
    assert.equal(ev['timestamp'], '2026-12-01T10:00:00.000Z');
  });

  it('latestOwners keeps the latest per batch, and an empty owner clears it', () => {
    const records = [
      owner('batch-07', 'Ana', '2026-12-01T10:00:00.000Z'),
      owner('batch-07', 'Kim', '2026-12-01T11:00:00.000Z', 'Kim Other'),
      owner('batch-08', 'Lee', '2026-12-01T10:00:00.000Z'),
      owner('batch-08', '', '2026-12-01T12:00:00.000Z'),
      owner('batch-09', 'Old', '2026-12-01T09:00:00.000Z'),
    ].map(toOwnerBizEvent);
    records.push(toOwnerBizEvent(owner('batch-09', 'Earlier', '2026-12-01T08:00:00.000Z'))); // out of order
    const map = latestOwners(records);
    assert.deepEqual(map.get('batch-07'), { owner: 'Kim', by: 'Kim Other', at: '2026-12-01T11:00:00.000Z' });
    assert.equal(map.has('batch-08'), false);
    assert.equal(map.get('batch-09')?.owner, 'Old');
  });

  it('owner events are not release actions: parseReleaseRecords and the sheet ignore them', () => {
    const records = [toOwnerBizEvent(owner('batch-07', 'Ana', '2026-12-01T10:00:00.000Z')), toBizEvent(entry('published', '2026-12-01T10:05:00.000Z'))];
    const parsed = parseReleaseRecords(records);
    assert.deepEqual(parsed.map((e) => e.action), ['published']);
    assert.equal(sheetUpdatesFrom(parsed).length, 1);
    assert.equal(latestOwners([toBizEvent(entry('published', '2026-12-01T10:05:00.000Z'))]).size, 0);
  });

  it('ownerText trims, folds whitespace, drops control characters and clips; a non-string is rejected', () => {
    assert.equal(ownerText('  Ana \n (NOC   east) '), 'Ana (NOC east)');
    assert.equal(ownerText('a\u0007b'), 'ab');
    assert.equal(ownerText(''), '');
    assert.equal(ownerText('x'.repeat(200))?.length, 80);
    assert.equal(ownerText(42), undefined);
    assert.equal(ownerText(undefined), undefined);
  });
});

describe('sheetUpdatesFrom', () => {
  it('latest decisive action wins', () => {
    assert.deepEqual(sheetUpdatesFrom([entry('published', '2026-11-24T10:00:00Z'), entry('rollback', '2026-11-24T11:00:00Z')]), [
      { asset_id: 'obj-1', status: 'rolled-back', decision: 'Needs Review' },
    ]);
    assert.deepEqual(sheetUpdatesFrom([entry('rollback', '2026-11-24T10:00:00Z'), entry('published', '2026-11-24T11:00:00Z')]), [
      { asset_id: 'obj-1', status: 'promoted', decision: 'Published', promoted_at: '2026-11-24T11:00:00Z' },
    ]);
    assert.deepEqual(sheetUpdatesFrom([entry('recorded', '2026-11-24T11:00:00Z')]), [
      { asset_id: 'obj-1', status: 'promoted', decision: 'Published', promoted_at: '2026-11-24T11:00:00Z' },
    ]);
  });

  it('a later skip does not undo a publish', () => {
    assert.deepEqual(
      sheetUpdatesFrom([entry('published', '2026-11-24T10:00:00Z'), entry('skipped', '2026-11-24T12:00:00Z', { reason: 'changed since the check' })]),
      [{ asset_id: 'obj-1', status: 'promoted', decision: 'Published', promoted_at: '2026-11-24T10:00:00Z', reasons: 'release: changed since the check' }],
    );
  });

  it('a skip alone writes only reasons; checked is ignored', () => {
    assert.deepEqual(sheetUpdatesFrom([entry('checked', '2026-11-24T09:00:00Z'), entry('skipped', '2026-11-24T10:00:00Z', { reason: 'over the series cap' })]), [
      { asset_id: 'obj-1', reasons: 'release: over the series cap' },
    ]);
    assert.deepEqual(sheetUpdatesFrom([entry('checked', '2026-11-24T09:00:00Z')]), []);
  });

  it('entries arrive in any order and alerts are kept apart', () => {
    const rows = sheetUpdatesFrom([
      entry('rollback', '2026-11-24T11:00:00Z'),
      entry('published', '2026-11-24T10:00:00Z'),
      entry('published', '2026-11-24T10:30:00Z', { objectId: 'obj-2' }),
    ]);
    assert.deepEqual(rows.map((r) => [r.asset_id, r.status]), [['obj-1', 'rolled-back'], ['obj-2', 'promoted']]);
  });
});

describe('BizEventsClient', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('posts a JSON array with the token and throws on a non-2xx answer', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let status = 202;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(status === 202 ? '' : '{"error":{"message":"forbidden"}}', { status });
    }) as typeof fetch;
    const client = new BizEventsClient({ baseUrl: 'https://env.apps.dynatrace.com/', token: 'tok' });
    await client.ingest([{ 'event.provider': RELEASE_PROVIDER }]);
    assert.equal(calls[0]!.url, 'https://env.apps.dynatrace.com/platform/classic/environment-api/v2/bizevents/ingest');
    assert.equal((calls[0]!.init.headers as Record<string, string>)['Authorization'], 'Bearer tok');
    assert.equal(calls[0]!.init.body, JSON.stringify([{ 'event.provider': RELEASE_PROVIDER }]));
    status = 403;
    await assert.rejects(client.ingest([{}]), (e: unknown) => e instanceof BizEventsApiError && e.status === 403);
    assert.equal(calls.length, 2, 'no retry');
  });
});
