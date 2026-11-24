import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runReconcileReleases } from './reconcile-alert-releases.ts';
import { toBizEvent, type ReleaseEntry } from '../lib/release-log.ts';
import type { TrackerRow } from '../lib/tracker-xlsx.ts';

// reconcile-alert-releases: the release log → the alerts sheet.

const entry = (action: ReleaseEntry['action'], at: string, objectId: string, reason?: string): ReleaseEntry => ({
  action,
  at,
  tenant: 'nic55601',
  batch: 'batch-07',
  objectId,
  title: `Alert ${objectId}`,
  operatorId: 'op-1',
  operatorName: 'Sam',
  appVersion: '0.1.0',
  ...(reason ? { reason } : {}),
});

const LOG = [
  entry('checked', '2026-11-24T10:00:00Z', 'a-1'),
  entry('published', '2026-11-24T10:01:00Z', 'a-1'),
  entry('published', '2026-11-24T10:02:00Z', 'a-2'),
  entry('rollback', '2026-11-24T11:00:00Z', 'a-2'),
  entry('skipped', '2026-11-24T10:03:00Z', 'a-3', 'changed by owner-7 on 2026-11-20'),
  entry('published', '2026-11-24T10:04:00Z', 'a-gone'),
];

function deps(writes: TrackerRow[][]) {
  const queries: string[] = [];
  return {
    queries,
    deps: {
      query: async (dql: string) => {
        queries.push(dql);
        return { records: [...LOG.map(toBizEvent), { 'event.provider': 'cct.alert-release', 'event.type': 'probe' }] };
      },
      readSheet: async () => new Map([['a-1', {}], ['a-2', {}], ['a-3', {}]].map(([k, v]) => [k as string, v as Record<string, string>])),
      writeSheet: async (rows: TrackerRow[]) => {
        writes.push(rows);
      },
    },
  };
}

const args = { baseUrl: 'https://nic55601.apps.dynatrace.com', token: 't', trackerPath: 'x.xlsx', sinceIso: '2026-11-24T00:00:00Z' };

describe('runReconcileReleases', () => {
  it('prepare prints and does not write', async () => {
    const writes: TrackerRow[][] = [];
    const { deps: d, queries } = deps(writes);
    const r = await runReconcileReleases({ ...args, apply: false }, d);
    assert.equal(writes.length, 0);
    assert.equal(r.updates.length, 4);
    assert.match(queries[0]!, /from:"2026-11-24T00:00:00.000Z"/);
  });

  it('apply writes one row per alert with the latest decisive action, only for rows on the sheet', async () => {
    const writes: TrackerRow[][] = [];
    const r = await runReconcileReleases({ ...args, apply: true }, deps(writes).deps);
    assert.equal(writes.length, 1);
    const byId = Object.fromEntries(writes[0]!.map((row) => [row.asset_id, row]));
    assert.deepEqual(Object.keys(byId).sort(), ['a-1', 'a-2', 'a-3']);
    assert.equal(byId['a-1']!.status, 'promoted');
    assert.equal(byId['a-1']!.decision, 'Published');
    assert.equal(byId['a-1']!.promoted_at, '2026-11-24T10:01:00Z');
    assert.equal(byId['a-2']!.status, 'rolled-back');
    assert.equal(byId['a-2']!.decision, 'Needs Review');
    assert.equal(byId['a-3']!.status, undefined);
    assert.equal(byId['a-3']!.reasons, 'release: changed by owner-7 on 2026-11-20');
    assert.equal(byId['a-1']!.asset_type, 'anomaly-detector');
    assert.deepEqual(r.notOnSheet, ['a-gone']);
  });

  it('running twice writes the same rows', async () => {
    const writes: TrackerRow[][] = [];
    const d = deps(writes).deps;
    await runReconcileReleases({ ...args, apply: true }, d);
    await runReconcileReleases({ ...args, apply: true }, d);
    const strip = (rows: TrackerRow[]) => rows.map(({ tool_updated: _t, ...rest }) => rest);
    assert.deepEqual(strip(writes[0]!), strip(writes[1]!));
  });
});
