import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { planDriftMerge } from './drift-merge.ts';

const tile = (query: string, color = 'blue') => ({ type: 'data', query, visualizationSettings: { color } });
const dash = (tiles: Record<string, unknown>, vars: unknown[] = []) => ({ version: 15, variables: vars, tiles });

describe('planDriftMerge', () => {
  const base = dash({ '1': tile('classic one'), '2': tile('classic two') });

  it('takes the owner\'s presentation edits and keeps the reviewer\'s queries', () => {
    const ours = dash({ '1': tile('// classic one\nnew one'), '2': tile('// classic two\nnew two') });
    const theirs = dash({ '1': tile('classic one', 'red'), '2': tile('classic two') }, [{ key: 'env', value: 'prod' }]);
    const plan = planDriftMerge({ basedOn: 7, stagedVersion: 7, liveVersion: 8, base, ours, theirs });
    assert.equal(plan.kind, 'merged');
    if (plan.kind !== 'merged') return;
    assert.deepEqual(plan.merged, dash({ '1': tile('// classic one\nnew one', 'red'), '2': tile('// classic two\nnew two') }, [{ key: 'env', value: 'prod' }]));
  });

  it('refuses to write when the owner edited a query the migration rewrote', () => {
    const ours = dash({ '1': tile('new one'), '2': tile('classic two') });
    const theirs = dash({ '1': tile('classic one, edited'), '2': tile('classic two') });
    const plan = planDriftMerge({ basedOn: 7, stagedVersion: 7, liveVersion: 9, base, ours, theirs });
    assert.equal(plan.kind, 'conflicts');
    if (plan.kind === 'conflicts') assert.deepEqual(plan.report.conflicts, ['tiles.1.query']);
  });

  it('refuses without the true base: a download that is not the staged version', () => {
    const plan = planDriftMerge({ basedOn: 7, stagedVersion: 8, liveVersion: 9, base, ours: base, theirs: base });
    assert.equal(plan.kind, 'no-base');
    if (plan.kind === 'no-base') assert.match(plan.reason, /v8 but the copy was staged from v7/);
    assert.equal(planDriftMerge({ stagedVersion: 7, liveVersion: 9, base, ours: base, theirs: base }).kind, 'no-base');
  });

  it('nothing to do when the original has not moved', () => {
    assert.equal(planDriftMerge({ basedOn: 7, stagedVersion: 7, liveVersion: 7, base, ours: base, theirs: base }).kind, 'no-drift');
  });
});
