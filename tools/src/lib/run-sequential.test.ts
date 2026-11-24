import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runSequential } from './run-sequential.ts';

// The release app drives a batch one alert per function call; the first answer
// that says stop (a refused token) ends the run.

describe('runSequential', () => {
  it('calls in order and reports each result', async () => {
    const calls: string[] = [];
    const seen: Array<[string, number]> = [];
    const r = await runSequential(['a', 'b', 'c'], async (id) => {
      calls.push(id);
      return { n: calls.length };
    }, (id, res) => seen.push([id, 'n' in res ? res.n : -1]));
    assert.equal(r, 'done');
    assert.deepEqual(calls, ['a', 'b', 'c']);
    assert.deepEqual(seen, [['a', 1], ['b', 2], ['c', 3]]);
  });

  it('stops at the first stop result and makes no further calls', async () => {
    const calls: string[] = [];
    const r = await runSequential(['a', 'b', 'c'], async (id) => {
      calls.push(id);
      return id === 'b' ? { stop: true as const } : {};
    }, () => {});
    assert.equal(r, 'stopped');
    assert.deepEqual(calls, ['a', 'b']);
  });

  it('a thrown call is reported as an error result and the run goes on', async () => {
    const seen: unknown[] = [];
    const r = await runSequential(['a', 'b'], async (id) => {
      if (id === 'a') throw new Error('network');
      return { ok: true };
    }, (_id, res) => seen.push(res));
    assert.equal(r, 'done');
    assert.deepEqual(seen, [{ error: 'network' }, { ok: true }]);
  });
});
