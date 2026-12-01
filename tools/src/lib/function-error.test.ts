import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isFunctionError, reportErrors } from './function-error.ts';

// The JS runtime answers a function that throws with a bare "Uncaught error",
// so the release functions return their error message instead.

describe('reportErrors', () => {
  it('passes a result through untouched', async () => {
    const logged: string[] = [];
    const r = await reportErrors('list-batches', async () => [{ batch: 'batch-01' }], (l) => logged.push(l));
    assert.deepEqual(r, [{ batch: 'batch-01' }]);
    assert.deepEqual(logged, []);
  });

  it('returns and logs the message of a thrown error', async () => {
    const logged: string[] = [];
    const r = await reportErrors('list-batches', async () => {
      throw new Error('HTTP 403 on /documents');
    }, (l) => logged.push(l));
    assert.deepEqual(r, { functionError: 'HTTP 403 on /documents' });
    assert.deepEqual(logged, ['list-batches failed: HTTP 403 on /documents']);
  });

  it('reports a thrown non-Error and an empty message readably', async () => {
    assert.deepEqual(await reportErrors('f', async () => { throw 'plain'; }, () => {}), { functionError: 'plain' });
    assert.deepEqual(await reportErrors('f', async () => { throw new Error(''); }, () => {}), { functionError: 'f failed with no message' });
  });

  it('clips a long message', async () => {
    const r = await reportErrors('f', async () => { throw new Error('x'.repeat(5000)); }, () => {});
    assert.ok(isFunctionError(r));
    assert.equal(r.functionError.length, 1000);
  });
});

describe('isFunctionError', () => {
  it('recognises only the error shape', () => {
    assert.equal(isFunctionError({ functionError: 'm' }), true);
    assert.equal(isFunctionError({ error: 'm' }), false);
    assert.equal(isFunctionError([]), false);
    assert.equal(isFunctionError(null), false);
    assert.equal(isFunctionError('functionError'), false);
  });
});
