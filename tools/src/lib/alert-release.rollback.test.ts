import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { alertHealth, rollbackAlert } from './alert-release.ts';
import { detectorQuery } from './detector-value.ts';
import {
  APP,
  APPROVED,
  CLASSIC,
  NB,
  OWNER,
  OWNER_Q,
  auditRow,
  ctxOf,
  detectorValue,
  notebook,
  world,
  type World,
} from './__testing__/release-world.ts';

// Rolling back one alert, and its health after publishing.

const ID = 'a-1';
const PUBLISHED_AT = '2026-11-23T12:00:00.000Z'; // 24 h before NOW

async function publishedWorld(): Promise<World> {
  const w = world({ content: { [NB]: await notebook([ID], { [ID]: { decision: 'Ready To Publish' } }) } });
  const before = { ...detectorValue(CLASSIC), eventTemplate: { properties: [{ key: 'event.name', value: 'Backlog on {dims:dt.entity.custom_device.name}' }] } };
  const after = detectorValue(APPROVED);
  w.live.set(ID, { value: structuredClone(after), updateToken: 'tok-live' });
  w.audit = [auditRow(PUBLISHED_AT, APP, ID, before, after)];
  return w;
}

describe('rollbackAlert', () => {
  it('restores the pre-publish query and event fields onto the current value and keeps a later threshold change', async () => {
    const w = await publishedWorld();
    w.live.get(ID)!.value = detectorValue(APPROVED, '300'); // owner raised the threshold after publishing
    const r = await rollbackAlert('batch-07', ID, ctxOf(w));
    assert.deepEqual(r, { result: 'rolled-back' });
    const stored = w.live.get(ID)!.value;
    assert.equal(detectorQuery(stored), CLASSIC);
    assert.deepEqual((stored.eventTemplate as { properties: unknown }).properties, [{ key: 'event.name', value: 'Backlog on {dims:dt.entity.custom_device.name}' }]);
    assert.equal(((stored.analyzer as { input: Array<{ key: string; value: string }> }).input.find((i) => i.key === 'threshold'))!.value, '300');
    const put = w.puts.find((p) => !p.validateOnly)!;
    assert.equal(put.body.updateToken, 'tok-live');
  });

  it('takes away the query offset the publish added; keeps one the owner set since', async () => {
    const published = await publishedWorld();
    const after = { ...detectorValue(APPROVED), executionSettings: { queryOffset: 10 } };
    published.live.get(ID)!.value = structuredClone(after);
    published.audit[0]!.after = JSON.stringify(after);
    assert.deepEqual(await rollbackAlert('batch-07', ID, ctxOf(published)), { result: 'rolled-back' });
    assert.deepEqual(published.live.get(ID)!.value.executionSettings, {});

    const owner = await publishedWorld();
    owner.live.get(ID)!.value = { ...detectorValue(APPROVED), executionSettings: { queryOffset: 20 } };
    assert.deepEqual(await rollbackAlert('batch-07', ID, ctxOf(owner)), { result: 'rolled-back' });
    assert.deepEqual(owner.live.get(ID)!.value.executionSettings, { queryOffset: 20 });
  });

  it('rollback right after publish with no audit entry yet says to try again', async () => {
    const w = await publishedWorld();
    w.audit = [];
    const r = await rollbackAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'refused');
    assert.match((r as { reason: string }).reason, /try again shortly/);
    assert.equal(w.puts.length, 0);
  });

  it('rollback refuses an owner edit since publishing', async () => {
    const w = await publishedWorld();
    w.live.get(ID)!.value = detectorValue(OWNER_Q);
    w.audit.push(auditRow('2026-11-23T18:00:00.000Z', OWNER, ID, detectorValue(APPROVED), detectorValue(OWNER_Q)));
    const r = await rollbackAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'refused');
    assert.match((r as { reason: string }).reason, /edited by owner-7 on 2026-11-23/);
    assert.equal(w.puts.length, 0);
  });

  it('rollback logs one entry', async () => {
    const w = await publishedWorld();
    await rollbackAlert('batch-07', ID, ctxOf(w));
    assert.deepEqual(w.ingested.map((e) => e['event.type']), ['rollback']);
    assert.equal(w.ingested[0]!['cct.operator.name'], 'Sam Operator');
  });
});

describe('alertHealth', () => {
  it('health compares equal windows and flags a noisy alert', async () => {
    const w = await publishedWorld();
    const seen: string[] = [];
    w.rows = (q) => {
      seen.push(q);
      if (q.startsWith('fetch dt.davis.events') && q.includes(`from:"${PUBLISHED_AT}"`)) {
        return [
          { 'dt.settings.object_id': ID, entity: 'E-1', events: '10', longestMinutes: '42' },
          { 'dt.settings.object_id': ID, entity: 'E-2', events: '6', longestMinutes: '7' },
        ];
      }
      if (q.startsWith('fetch dt.davis.events')) return [{ 'dt.settings.object_id': ID, entity: 'E-1', events: '5', longestMinutes: '3' }];
      if (q.includes('ANOMALY_DETECTOR_STATUS_EVENT')) {
        // A lasting timeout (12 failed runs) and a one-off warning.
        return [
          { 'dt.settings.object_id': ID, 'davis.anomaly_detector.status': 'ERROR', 'davis.anomaly_detector.message': 'timeout', n: '12' },
          { 'dt.settings.object_id': ID, 'davis.anomaly_detector.status': 'WARNING', 'davis.anomaly_detector.message': 'slow', n: '1' },
        ];
      }
      return [];
    };
    const h = await alertHealth('batch-07', ID, ctxOf(w));
    assert.equal(h.publishedAt, PUBLISHED_AT);
    assert.equal(h.hoursSince, 24);
    assert.equal(h.eventsSince, 16);
    assert.equal(h.eventsBefore, 5);
    assert.equal(h.entitiesSince, 2);
    assert.equal(h.longestOpenMinutes, 42);
    assert.equal(h.maxEventsOneEntity, 10);
    assert.deepEqual(h.statusProblems, [{ status: 'ERROR', message: 'timeout', count: 12 }]);
    assert.equal(h.oneOffProblems, 1);
    assert.equal(h.statusWindowHours, 24);
    assert.deepEqual(h.flags, ['noisy', 'errors']);
    // The window before publishing has the same length, ending at the publish.
    assert.ok(seen.some((q) => q.includes('from:"2026-11-22T12:00:00.000Z", to:"2026-11-23T12:00:00.000Z"')));
    // Published 24 hours ago: the run status is read since publishing.
    assert.ok(seen.some((q) => q.startsWith(`fetch dt.system.events, from:"${PUBLISHED_AT}"`)));
  });

  it('run status covers only the last 24 hours of an older release', async () => {
    const w = await publishedWorld();
    const seen: string[] = [];
    w.rows = (q) => (seen.push(q), []);
    const ctx = ctxOf(w);
    const later = { ...ctx, now: () => new Date(Date.parse(PUBLISHED_AT) + 72 * 36e5) };
    const h = await alertHealth('batch-07', ID, later);
    assert.equal(h.hoursSince, 72);
    assert.equal(h.statusWindowHours, 24);
    assert.ok(seen.some((q) => q.startsWith('fetch dt.system.events, from:"2026-11-25T12:00:00.000Z"')));
    assert.deepEqual(h.statusProblems, []);
  });
});
