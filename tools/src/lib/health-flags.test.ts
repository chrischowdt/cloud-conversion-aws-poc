import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_THRESHOLDS, LASTING_FAILURES, eventsQuery, healthFlags, runStatus, statusQuery, type AlertHealth } from './health-flags.ts';

// What the release app's Health page flags after a release: noisy (many more
// events than before publishing), storm (many entities), errors / warnings
// (the detector's own run status, only when it keeps coming back).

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
  statusWindowHours: 24,
  oneOffProblems: 0,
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

  it('a lasting ERROR is errors, a lasting WARNING is warnings; INFO is neither', () => {
    assert.deepEqual(flags({ statusProblems: [{ status: 'ERROR', message: 'timeout', count: 12 }] }), ['errors']);
    assert.deepEqual(flags({ statusProblems: [{ status: 'WARNING', message: 'slow', count: 30 }] }), ['warnings']);
    assert.deepEqual(flags({ statusProblems: [{ status: 'INFO', message: 'ok', count: 30 }] }), []);
  });

  it('one-off problems flag nothing', () => {
    assert.deepEqual(flags({ oneOffProblems: 12 }), []);
  });

  it('flags combine', () => {
    assert.deepEqual(flags({ eventsSince: 60, eventsBefore: 2, entitiesSince: 40, statusProblems: [{ status: 'ERROR', message: 'x', count: 15 }] }), [
      'noisy',
      'storm',
      'errors',
    ]);
  });

  it('thresholds come from the setting', () => {
    assert.deepEqual(healthFlags({ ...base, eventsSince: 12, eventsBefore: 5 }, { ...DEFAULT_THRESHOLDS, ratio: 2 }), ['noisy']);
  });
});

// Status rows as statusQuery returns them: one per status and message.
const row = (status: string, message: string, n = 1) => ({
  'dt.settings.object_id': 'obj-1',
  'davis.anomaly_detector.status': status,
  'davis.anomaly_detector.message': message,
  n: String(n),
});

describe('runStatus', () => {
  it('needs 10 failed runs of one status', () => {
    assert.equal(LASTING_FAILURES, 10);
  });

  // Lower, 2026-12-15: ZScaler EC2 CPU timed out 3 times in a day (of ~1,440
  // runs) and still showed as Run errors under the first rule. A one-off.
  it('fewer than 10 failures are one-offs', () => {
    const r = runStatus([
      row('ERROR', 'Maximum number of concurrent queries per tenant reached.', 2),
      row('ERROR', 'Query failed because the response time exceeded 10000 ms.', 7),
    ]);
    assert.deepEqual(r, { statusProblems: [], oneOffProblems: 9 });
  });

  it('10 failures are a lasting problem, counted per message, most first', () => {
    const r = runStatus([row('ERROR', "couldn't schedule", 3), row('ERROR', 'timeout', 7)]);
    assert.deepEqual(r, {
      statusProblems: [
        { status: 'ERROR', message: 'timeout', count: 7 },
        { status: 'ERROR', message: "couldn't schedule", count: 3 },
      ],
      oneOffProblems: 0,
    });
  });

  it('ERROR and WARNING are judged apart', () => {
    const r = runStatus([row('WARNING', 'model training did not finish', 180), row('ERROR', 'timeout', 9)]);
    assert.deepEqual(r, {
      statusProblems: [{ status: 'WARNING', message: 'model training did not finish', count: 180 }],
      oneOffProblems: 9,
    });
  });

  it('a lasting ERROR comes before a lasting WARNING; other statuses are ignored', () => {
    const r = runStatus([row('WARNING', 'slow', 50), row('ERROR', 'blocked', 1440), row('INFO', 'fine', 99)]);
    assert.deepEqual(r.statusProblems.map((p) => p.status), ['ERROR', 'WARNING']);
    assert.equal(r.oneOffProblems, 0);
  });

  it('a missing message reads as (no message)', () => {
    const r = runStatus([{ ...row('ERROR', '', 12), 'davis.anomaly_detector.message': null }]);
    assert.deepEqual(r.statusProblems, [{ status: 'ERROR', message: '(no message)', count: 12 }]);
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
    assert.match(q, /^fetch dt\.system\.events, from:"2026-11-24T10:00:00.000Z"/);
    assert.match(q, /event\.kind == "ANOMALY_DETECTOR_STATUS_EVENT"/);
    assert.match(q, /by:\{dt\.settings\.object_id, davis\.anomaly_detector\.status, davis\.anomaly_detector\.message\}/);
  });

  it('both reject an unsafe id', () => {
    assert.throws(() => eventsQuery(['a"b'], '2026-11-23T10:00:00Z', '2026-11-24T10:00:00Z'), /object id/);
    assert.throws(() => statusQuery([], '2026-11-24T10:00:00Z'), /object id/);
  });
});
