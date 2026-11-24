import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { auditEventsQuery, ownerDrift, parseAuditRecords, rollbackSource, type AuditEvent } from './audit-drift.ts';

// Drift and rollback for the release app, from the audit log
// (dt.system.events AUDIT_EVENT / SETTINGS, json_before + json_after).

const APP = 'svc-user-1';
const OWNER = 'owner-7';
const ID = 'obj-1';
const STAGED_AT = '2026-10-10T00:00:00.000Z';

const CLASSIC = 'timeseries v = avg(cloud.aws.sqs.messages_visible)';
const PUBLISHED = 'timeseries v = avg(`cloud.aws.sqs.ApproximateNumberOfMessagesVisible.By.QueueName`), by:{dt.smartscape_source.id}';
const OWNER_Q = 'timeseries v = max(cloud.aws.sqs.messages_visible)';

function value(query: string, threshold = '100', name = 'Backlog'): Record<string, unknown> {
  return {
    enabled: true,
    analyzer: { input: [{ key: 'query', value: query }, { key: 'threshold', value: threshold }] },
    eventTemplate: { properties: [{ key: 'event.name', value: name }] },
  };
}

const ev = (timestamp: string, userId: string, before: Record<string, unknown>, after: Record<string, unknown>): AuditEvent => ({
  timestamp,
  type: 'UPDATE',
  userId,
  objectId: ID,
  before,
  after,
});

describe('ownerDrift', () => {
  it('owner query change after staging is drift, with who and when', () => {
    const events = [ev('2026-10-20T10:00:00Z', OWNER, value(CLASSIC), value(OWNER_Q))];
    assert.deepEqual(ownerDrift(events, STAGED_AT, APP), { drift: true, at: '2026-10-20T10:00:00Z', by: OWNER });
  });

  it('a threshold-only change is not drift', () => {
    const events = [ev('2026-10-20T10:00:00Z', OWNER, value(CLASSIC, '100'), value(CLASSIC, '250'))];
    assert.deepEqual(ownerDrift(events, STAGED_AT, APP), { drift: false });
  });

  it('an event-template change is not drift', () => {
    const events = [ev('2026-10-20T10:00:00Z', OWNER, value(CLASSIC, '100', 'Backlog'), value(CLASSIC, '100', 'Queue backlog'))];
    assert.deepEqual(ownerDrift(events, STAGED_AT, APP), { drift: false });
  });

  it("the app's own publish and rollback are not drift", () => {
    const events = [
      ev('2026-11-24T10:00:00Z', APP, value(CLASSIC), value(PUBLISHED)),
      ev('2026-11-24T11:00:00Z', APP, value(PUBLISHED), value(CLASSIC)),
    ];
    assert.deepEqual(ownerDrift(events, STAGED_AT, APP), { drift: false });
  });

  it('changes before since are ignored', () => {
    const events = [ev('2026-10-01T10:00:00Z', OWNER, value(CLASSIC), value(OWNER_Q))];
    assert.deepEqual(ownerDrift(events, STAGED_AT, APP), { drift: false });
    // A sign-off moves `since` past the owner's change.
    const later = [ev('2026-10-20T10:00:00Z', OWNER, value(CLASSIC), value(OWNER_Q))];
    assert.deepEqual(ownerDrift(later, '2026-10-21T00:00:00Z', APP), { drift: false });
  });

  it('reports the latest owner change when there are several', () => {
    const events = [
      ev('2026-10-20T10:00:00Z', OWNER, value(CLASSIC), value(OWNER_Q)),
      ev('2026-10-22T10:00:00Z', 'owner-8', value(OWNER_Q), value(CLASSIC)),
    ];
    assert.deepEqual(ownerDrift(events, STAGED_AT, APP), { drift: true, at: '2026-10-22T10:00:00Z', by: 'owner-8' });
  });
});

describe('rollbackSource', () => {
  it("rollback finds the app's latest publish", () => {
    const events = [ev('2026-11-24T10:00:00Z', APP, value(CLASSIC), value(PUBLISHED))];
    const r = rollbackSource(events, APP, value(PUBLISHED));
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.at, '2026-11-24T10:00:00Z');
    assert.deepEqual(r.ok && r.before, value(CLASSIC));
  });

  it('a threshold edit after the publish does not block it', () => {
    const events = [
      ev('2026-11-24T10:00:00Z', APP, value(CLASSIC), value(PUBLISHED)),
      ev('2026-11-25T10:00:00Z', OWNER, value(PUBLISHED), value(PUBLISHED, '300')),
    ];
    assert.equal(rollbackSource(events, APP, value(PUBLISHED, '300')).ok, true);
  });

  it('rollback refuses when the owner edited after the publish', () => {
    const events = [
      ev('2026-11-24T10:00:00Z', APP, value(CLASSIC), value(PUBLISHED)),
      ev('2026-11-25T10:00:00Z', OWNER, value(PUBLISHED), value(OWNER_Q)),
    ];
    assert.deepEqual(rollbackSource(events, APP, value(OWNER_Q)), { ok: false, reason: 'edited-since', at: '2026-11-25T10:00:00Z', by: OWNER });
  });

  it('rollback with no app publish says so', () => {
    const events = [ev('2026-11-24T10:00:00Z', OWNER, value(CLASSIC), value(PUBLISHED))];
    assert.deepEqual(rollbackSource(events, APP, value(PUBLISHED)), { ok: false, reason: 'no-app-publish' });
    assert.deepEqual(rollbackSource([], APP, value(PUBLISHED)), { ok: false, reason: 'no-app-publish' });
  });
});

describe('auditEventsQuery', () => {
  it('names the schema, the ids and the start', () => {
    const q = auditEventsQuery(['obj-1', 'obj_2'], STAGED_AT);
    assert.match(q, /from:"2026-10-10T00:00:00.000Z"/);
    assert.match(q, /details\.dt\.settings\.schema_id == "builtin:davis\.anomaly-detectors"/);
    assert.match(q, /in\(details\.dt\.settings\.object_id, array\("obj-1", "obj_2"\)\)/);
    assert.match(q, /sort timestamp asc/);
  });

  it('auditEventsQuery rejects an id with a quote', () => {
    assert.throws(() => auditEventsQuery(['obj"1'], STAGED_AT), /object id/);
    assert.throws(() => auditEventsQuery(['obj-1'], 'not a date'), /date/);
    assert.throws(() => auditEventsQuery([], STAGED_AT), /object id/);
  });
});

describe('parseAuditRecords', () => {
  it('parses json_before / json_after and keeps the rest', () => {
    const [e] = parseAuditRecords([
      { timestamp: '2026-11-24T10:00:00Z', 'event.type': 'UPDATE', 'user.id': APP, oid: ID, before: JSON.stringify(value(CLASSIC)), after: JSON.stringify(value(PUBLISHED)) },
    ]);
    assert.deepEqual(e, { timestamp: '2026-11-24T10:00:00Z', type: 'UPDATE', userId: APP, objectId: ID, before: value(CLASSIC), after: value(PUBLISHED) });
  });

  it('tolerates unparseable json_before', () => {
    const [e] = parseAuditRecords([{ timestamp: 't', 'event.type': 'UPDATE', 'user.id': APP, oid: ID, before: '{not json', after: null }]);
    assert.equal(e!.before, undefined);
    assert.equal(e!.after, undefined);
  });
});
