import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_THRESHOLDS, eventsQuery, healthFlags, statusQuery, type AlertHealth } from './health-flags.ts';

// What the release app's Health page flags after a release: noisy (many more
// events than before publishing), storm (many entities), errors (the
// detector's own run status).

const base: AlertHealth = {
  objectId: 'obj-1',
  publishedAt: '2026-11-24T10:00:00Z',
  hoursSince: 24,
  eventsSince: 0,
  eventsBefore: 0,
  entitiesSince: 0,
  longestOpenMinutes: 0,
  maxEventsOneEntity: 0,
  statusProblems: [],
};
const flags = (h: Partial<AlertHealth>) => healthFlags({ ...base, ...h }, DEFAULT_THRESHOLDS);

describe('healthFlags', () => {
  it('defaults', () => {
    assert.deepEqual(DEFAULT_THRESHOLDS, { ratio: 3, minEvents: 5, perDayNoBaseline: 10, entities: 25 });
  });

  it('3x and at least 5 is noisy', () => {
    assert.deepEqual(flags({ eventsSince: 16, eventsBefore: 5 }), ['noisy']);
    assert.deepEqual(flags({ eventsSince: 12, eventsBefore: 5 }), []);
  });

  it('fewer than minEvents is never noisy by ratio', () => {
    assert.deepEqual(flags({ eventsSince: 4, eventsBefore: 1 }), []);
  });

  it('no baseline uses events per day, floored at one day', () => {
    assert.deepEqual(flags({ eventsSince: 11, eventsBefore: 0, hoursSince: 6 }), ['noisy']);
    assert.deepEqual(flags({ eventsSince: 9, eventsBefore: 0, hoursSince: 6 }), []);
    assert.deepEqual(flags({ eventsSince: 30, eventsBefore: 0, hoursSince: 72 }), []);
    assert.deepEqual(flags({ eventsSince: 31, eventsBefore: 0, hoursSince: 72 }), ['noisy']);
  });

  it('more than 25 entities is a storm', () => {
    assert.deepEqual(flags({ entitiesSince: 26 }), ['storm']);
    assert.deepEqual(flags({ entitiesSince: 25 }), []);
  });

  it('ERROR or WARNING is errors; INFO is not', () => {
    assert.deepEqual(flags({ statusProblems: [{ status: 'ERROR', message: 'timeout', count: 3 }] }), ['errors']);
    assert.deepEqual(flags({ statusProblems: [{ status: 'WARNING', message: 'slow', count: 1 }] }), ['errors']);
    assert.deepEqual(flags({ statusProblems: [{ status: 'INFO', message: 'ok', count: 9 }] }), []);
  });

  it('flags combine', () => {
    assert.deepEqual(flags({ eventsSince: 60, eventsBefore: 2, entitiesSince: 40, statusProblems: [{ status: 'ERROR', message: 'x', count: 1 }] }), [
      'noisy',
      'storm',
      'errors',
    ]);
  });

  it('thresholds come from the setting', () => {
    assert.deepEqual(healthFlags({ ...base, eventsSince: 12, eventsBefore: 5 }, { ...DEFAULT_THRESHOLDS, ratio: 2 }), ['noisy']);
  });
});

describe('health queries', () => {
  it('eventsQuery reads detector events for the ids in the window', () => {
    const q = eventsQuery(['obj-1', 'obj-2'], '2026-11-23T10:00:00Z', '2026-11-24T10:00:00Z');
    assert.match(q, /^fetch dt\.davis\.events, from:"2026-11-23T10:00:00.000Z", to:"2026-11-24T10:00:00.000Z"/);
    assert.match(q, /dt\.settings\.schema_id == "builtin:davis\.anomaly-detectors"/);
    assert.match(q, /in\(dt\.settings\.object_id, array\("obj-1", "obj-2"\)\)/);
    assert.match(q, /by:\{dt\.settings\.object_id, entity\}/);
  });

  it('statusQuery is the runbook soak query', () => {
    const q = statusQuery(['obj-1'], '2026-11-24T10:00:00Z');
    assert.match(q, /event\.kind == "ANOMALY_DETECTOR_STATUS_EVENT"/);
    assert.match(q, /davis\.anomaly_detector\.status, davis\.anomaly_detector\.message/);
  });

  it('both reject an unsafe id', () => {
    assert.throws(() => eventsQuery(['a"b'], '2026-11-23T10:00:00Z', '2026-11-24T10:00:00Z'), /object id/);
    assert.throws(() => statusQuery([], '2026-11-24T10:00:00Z'), /object id/);
  });
});
