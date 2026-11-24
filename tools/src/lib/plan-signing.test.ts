import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { PLAN_MAX_AGE_MS, canonicalJson, signPlan, verifyPlan } from './plan-signing.ts';

// The release app's check step signs the value it built; the publish step only
// writes a value that comes back with a valid, fresh signature, so nothing the
// browser makes up can reach a live alert.

const SECRET = 'a-very-long-random-signing-secret-0123456789';
const NOW = new Date('2026-11-24T10:00:00.000Z');
const PLAN = { objectId: 'obj-1', value: { analyzer: { input: [{ key: 'query', value: 'fetch logs' }] }, enabled: true } };

describe('plan signing', () => {
  it('round trip verifies', async () => {
    const signed = await signPlan(PLAN, SECRET, NOW);
    assert.equal(signed.issuedAt, NOW.toISOString());
    assert.match(signed.signature, /^[0-9a-f]{64}$/);
    assert.deepEqual(await verifyPlan(signed, SECRET, new Date(NOW.getTime() + 60_000)), { ok: true, plan: PLAN });
  });

  it('a changed value is bad-signature', async () => {
    const signed = await signPlan(PLAN, SECRET, NOW);
    const tampered = structuredClone(signed);
    (tampered.plan.value.analyzer.input[0] as { value: string }).value = 'fetch logs | fieldsRemove content';
    assert.deepEqual(await verifyPlan(tampered, SECRET, NOW), { ok: false, reason: 'bad-signature' });
    assert.deepEqual(await verifyPlan({ ...signed, issuedAt: new Date(NOW.getTime() - 1000).toISOString() }, SECRET, NOW), { ok: false, reason: 'bad-signature' });
  });

  it('key order does not matter', async () => {
    const signed = await signPlan(PLAN, SECRET, NOW);
    const reordered = { ...signed, plan: { value: { enabled: true, analyzer: PLAN.value.analyzer }, objectId: 'obj-1' } };
    assert.equal((await verifyPlan(reordered, SECRET, NOW)).ok, true);
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
  });

  it('31 minutes old is expired', async () => {
    const signed = await signPlan(PLAN, SECRET, NOW);
    assert.equal(PLAN_MAX_AGE_MS, 30 * 60_000);
    assert.deepEqual(await verifyPlan(signed, SECRET, new Date(NOW.getTime() + 31 * 60_000)), { ok: false, reason: 'expired' });
    assert.equal((await verifyPlan(signed, SECRET, new Date(NOW.getTime() + 29 * 60_000))).ok, true);
  });

  it('the wrong secret is bad-signature', async () => {
    const signed = await signPlan(PLAN, SECRET, NOW);
    assert.deepEqual(await verifyPlan(signed, 'another-secret-another-secret-123456', NOW), { ok: false, reason: 'bad-signature' });
  });

  it('a missing field is malformed', async () => {
    const signed = await signPlan(PLAN, SECRET, NOW);
    assert.deepEqual(await verifyPlan({ plan: PLAN, issuedAt: signed.issuedAt }, SECRET, NOW), { ok: false, reason: 'malformed' });
    assert.deepEqual(await verifyPlan(null, SECRET, NOW), { ok: false, reason: 'malformed' });
    assert.deepEqual(await verifyPlan({ ...signed, signature: 'zz' }, SECRET, NOW), { ok: false, reason: 'malformed' });
    const future = await signPlan(PLAN, SECRET, new Date(NOW.getTime() + 5 * 60_000));
    assert.deepEqual(await verifyPlan(future, SECRET, NOW), { ok: false, reason: 'malformed' });
  });
});
