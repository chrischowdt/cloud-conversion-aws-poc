import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { checkAlert, publishAlert, type PublishPlan } from './alert-release.ts';
import { signPlan, verifyPlan, type SignedPlan } from './plan-signing.ts';
import { detectorQuery } from './detector-value.ts';
import { queryHash } from './approval-sync.ts';
import {
  APP,
  APPROVED,
  CLASSIC,
  NB,
  NOW,
  OWNER,
  OWNER_Q,
  SECRET,
  auditRow,
  ctxOf,
  detectorValue,
  notebook,
  world,
  type World,
} from './__testing__/release-world.ts';
import { SettingsApiError } from '../dynatrace/settings.ts';
import { DqlError } from '../dynatrace/dql.ts';

// Checking and publishing one alert from the release app.

const ID = 'a-1';

async function readyWorld(o: { decision?: string; override?: string; query?: string; live?: string } = {}): Promise<World> {
  const w = world({
    content: { [NB]: await notebook([ID], { [ID]: { decision: o.decision ?? 'Ready To Publish', override: o.override } }, o.query ? { [ID]: o.query } : {}) },
  });
  w.live.set(ID, { value: detectorValue(o.live ?? CLASSIC), updateToken: 'tok-live' });
  return w;
}

const typesOf = (w: World) => w.ingested.map((e) => e['event.type']);
const realPuts = (w: World) => w.puts.filter((p) => !p.validateOnly);

async function readyPlan(w: World): Promise<SignedPlan<PublishPlan>> {
  const r = await checkAlert('batch-07', ID, ctxOf(w));
  assert.equal(r.result, 'ready', JSON.stringify(r));
  w.ingested.length = 0;
  w.puts.length = 0;
  return (r as { signed: SignedPlan<PublishPlan> }).signed;
}

describe('checkAlert', () => {
  it('ready returns a verifiable plan and logs one checked entry', async () => {
    const w = await readyWorld();
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'ready', JSON.stringify(r));
    const v = await verifyPlan<PublishPlan>((r as { signed: unknown }).signed, SECRET, NOW);
    assert.equal(v.ok, true);
    assert.equal(v.ok && detectorQuery(v.plan.value), APPROVED);
    assert.deepEqual(v.ok && v.plan.liveValue, detectorValue(CLASSIC));
    assert.deepEqual(typesOf(w), ['checked']);
    assert.equal(w.ingested[0]!['cct.operator.name'], 'Sam Operator');
    assert.equal(realPuts(w).length, 0, 'a check never writes');
  });

  it('not synced is skipped', async () => {
    const w = world({ content: { [NB]: await notebook([ID], {}) } });
    w.live.set(ID, { value: detectorValue(CLASSIC) });
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'skipped');
    assert.equal((r as { gate: string }).gate, 'not approved');
    assert.match(r.reasons[0]!, /not synced/);
    assert.deepEqual(typesOf(w), ['skipped']);
  });

  it('edited after approval is skipped', async () => {
    const w = await readyWorld();
    const tile = w.content[NB]!.sections.find((s) => s.id === `dql-${ID}`) as { state: { input: { value: string } } };
    tile.state.input.value = tile.state.input.value.replace('avg(', 'max(');
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal((r as { gate: string }).gate, 'not approved');
    assert.match(r.reasons[0]!, /edited after the approval/);
  });

  it('a missing alert is skipped', async () => {
    const w = await readyWorld();
    w.live.delete(ID);
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'skipped');
    assert.match(r.reasons[0]!, /no longer exists/);
  });

  it('an empty query is skipped', async () => {
    const w = await readyWorld({ query: '// commented out\n// timeseries x = avg(y)' });
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal((r as { gate: string }).gate, 'empty query');
  });

  it("owner drift is skipped with who and when", async () => {
    const w = await readyWorld({ live: OWNER_Q });
    w.audit = [auditRow('2026-10-20T10:00:00Z', OWNER, ID, detectorValue(CLASSIC), detectorValue(OWNER_Q))];
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal((r as { gate: string }).gate, 'changed by owner');
    assert.match(r.reasons[0]!, /changed by owner-7 on 2026-10-20/);
  });

  it('a sign-off clears drift up to its time', async () => {
    const w = await readyWorld({ live: OWNER_Q, override: 'Owner change reviewed' });
    w.audit = [auditRow('2026-10-20T10:00:00Z', OWNER, ID, detectorValue(CLASSIC), detectorValue(OWNER_Q))];
    assert.equal((await checkAlert('batch-07', ID, ctxOf(w))).result, 'ready');
  });

  it('a live alert already on the approved query skips drift and is recorded', async () => {
    const w = await readyWorld({ live: APPROVED });
    w.audit = [auditRow('2026-10-20T10:00:00Z', OWNER, ID, detectorValue(CLASSIC), detectorValue(APPROVED))];
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'recorded', JSON.stringify(r));
    assert.deepEqual(typesOf(w), ['recorded']);
  });

  it('check past the deadline writes nothing', async () => {
    const w = await readyWorld();
    w.dqlHang = true;
    const r = await checkAlert('batch-07', ID, ctxOf(w, undefined, { deadlineMs: 50 }));
    assert.equal(r.result, 'skipped');
    assert.equal((r as { gate: string }).gate, 'took too long');
    assert.match(r.reasons[0]!, /try again/);
    assert.equal(w.puts.length, 0);
    assert.equal(w.ingested.length, 0);
  });

  it('check stops on 401', async () => {
    const w = await readyWorld();
    w.dqlError = new DqlError(401, '/query:execute', '{"error":{"message":"unauthorized"}}');
    const r = await checkAlert('batch-07', ID, ctxOf(w));
    assert.equal(r.result, 'skipped');
    assert.equal((r as { stop?: true }).stop, true);
  });
});

describe('publishAlert', () => {
  it('publishes the checked value with the re-read updateToken and logs it', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    const r = await publishAlert(signed, ctxOf(w));
    assert.deepEqual(r, { result: 'published' });
    const puts = realPuts(w);
    assert.equal(puts.length, 1);
    assert.equal(puts[0]!.body.updateToken, 'tok-live');
    assert.deepEqual(puts[0]!.body.value, signed.plan.value);
    assert.equal(detectorQuery(w.live.get(ID)!.value), APPROVED);
    assert.deepEqual(typesOf(w), ['published']);
    assert.equal(w.ingested[0]!['cct.query_hash'], await queryHash(APPROVED));
  });

  it('a tampered or expired plan is refused', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    const tampered = structuredClone(signed);
    (tampered.plan.value as { enabled: boolean }).enabled = false;
    const r1 = await publishAlert(tampered, ctxOf(w));
    assert.equal(r1.result, 'skipped');
    assert.match((r1 as { reason: string }).reason, /check it again/);
    const old = await signPlan(signed.plan, SECRET, new Date(NOW.getTime() - 31 * 60_000));
    const r2 = await publishAlert(old, ctxOf(w));
    assert.match((r2 as { reason: string }).reason, /more than 30 minutes old/);
    assert.equal(realPuts(w).length, 0);
  });

  it('an alert changed since the check is skipped', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.live.get(ID)!.value = detectorValue(CLASSIC, '250');
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'skipped');
    assert.match((r as { reason: string }).reason, /changed since the check/);
    assert.equal(realPuts(w).length, 0);
  });

  it('already published by someone else is recorded, not written twice', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.live.get(ID)!.value = structuredClone(signed.plan.value);
    assert.deepEqual(await publishAlert(signed, ctxOf(w)), { result: 'recorded' });
    assert.equal(realPuts(w).length, 0);
    assert.deepEqual(typesOf(w), ['recorded']);
  });

  it('409 is changed since the check', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.putError = (_n, vo) => (vo ? undefined : new SettingsApiError(409, '/settings/objects/a-1', '{"error":{"code":409}}'));
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'skipped');
    assert.match((r as { reason: string }).reason, /changed since the check/);
  });

  it('403 stops the batch', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.putError = (_n, vo) => (vo ? undefined : new SettingsApiError(403, '/settings/objects/a-1', '{"error":{"code":403}}'));
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'failed');
    assert.equal((r as { stop?: true }).stop, true);
  });

  it('500 then a re-read equal to the plan is published with a warning', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.storeBeforeError = true;
    w.putError = (_n, vo) => (vo ? undefined : new SettingsApiError(500, '/settings/objects/a-1', '{"error":{"code":500}}'));
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'published');
    assert.match((r as { warning?: string }).warning ?? '', /answer was lost; confirmed by re-reading/);
    assert.equal(realPuts(w).length, 1);
  });

  it('500 then a different re-read is failed and not re-sent', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.putError = (_n, vo) => (vo ? undefined : new SettingsApiError(500, '/settings/objects/a-1', '{"error":{"code":500}}'));
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'failed');
    assert.match((r as { reason: string }).reason, /not retried/);
    assert.equal(realPuts(w).length, 1);
  });

  it('a stored value that differs is failed', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.storeTransform = (v) => ({ ...v, analyzer: { input: [{ key: 'query', value: 'timeseries other = avg(x)' }] } });
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'failed');
    assert.match((r as { reason: string }).reason, /stored value differs/);
  });

  it('an ingest failure keeps published, with a warning', async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    w.ingestError = new Error('ingest refused');
    const r = await publishAlert(signed, ctxOf(w));
    assert.equal(r.result, 'published');
    assert.match((r as { warning?: string }).warning ?? '', /release log write failed: ingest refused/);
  });

  it("the app's own audit write is not drift on the next check", async () => {
    const w = await readyWorld();
    const signed = await readyPlan(w);
    await publishAlert(signed, ctxOf(w));
    w.audit = [auditRow('2026-11-24T12:00:00Z', APP, ID, detectorValue(CLASSIC), w.live.get(ID)!.value)];
    assert.equal((await checkAlert('batch-07', ID, ctxOf(w))).result, 'recorded');
  });
});
