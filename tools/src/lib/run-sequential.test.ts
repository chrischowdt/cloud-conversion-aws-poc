import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runLimited, runSequential } from './run-sequential.ts';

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

/** A call whose answer arrives only when the test releases it. */
function gated() {
  const open = new Map<string, () => void>();
  const started: string[] = [];
  const call = (id: string, result: object = {}) =>
    new Promise<object>((resolve) => {
      started.push(id);
      open.set(id, () => resolve(result));
    });
  const release = async (id: string) => {
    open.get(id)!();
    open.delete(id);
    await new Promise((r) => setImmediate(r));
  };
  return { call, release, started, inFlight: () => [...open.keys()] };
}

describe('runLimited', () => {
  it('keeps at most `limit` calls in flight and starts the next as one lands', async () => {
    const g = gated();
    const seen: string[] = [];
    const run = runLimited(['a', 'b', 'c', 'd'], 2, (id) => g.call(id), (id) => seen.push(id));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(g.inFlight(), ['a', 'b']);
    await g.release('b');
    assert.deepEqual(g.inFlight(), ['a', 'c']);
    await g.release('a');
    await g.release('c');
    await g.release('d');
    assert.equal(await run, 'done');
    assert.deepEqual(seen, ['b', 'a', 'c', 'd']);
    assert.deepEqual(g.started, ['a', 'b', 'c', 'd']);
  });

  it('tells which call starts, before it is made', async () => {
    const events: string[] = [];
    await runLimited(['a', 'b'], 2, async (id) => (events.push(`call ${id}`), {}), (id) => events.push(`done ${id}`), (id) => events.push(`start ${id}`));
    assert.deepEqual(events.slice(0, 2), ['start a', 'call a']);
    assert.ok(events.includes('start b'));
  });

  it('after a stop, starts nothing new but reports the calls already in flight', async () => {
    const g = gated();
    const seen: string[] = [];
    const run = runLimited(['a', 'b', 'c', 'd'], 2, (id) => g.call(id, id === 'a' ? { stop: true } : {}), (id) => seen.push(id));
    await new Promise((r) => setImmediate(r));
    await g.release('a');
    assert.deepEqual(g.inFlight(), ['b'], 'nothing new starts after a stop');
    await g.release('b');
    assert.equal(await run, 'stopped');
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual(g.started, ['a', 'b']);
  });

  it('a limit of 1 is the sequential run', async () => {
    const calls: string[] = [];
    const r = await runLimited(['a', 'b', 'c'], 1, async (id) => (calls.push(id), id === 'b' ? { stop: true as const } : {}), () => {});
    assert.equal(r, 'stopped');
    assert.deepEqual(calls, ['a', 'b']);
  });
});
