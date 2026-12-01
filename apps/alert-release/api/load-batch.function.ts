import { loadBatch, type BatchView } from '../../../tools/src/lib/alert-release.ts';
import { reportErrors, type FunctionError } from '../../../tools/src/lib/function-error.ts';
import { batchOf, loadContext } from './connection.ts';

/** One batch: each alert's approval, state, reason and links. */
export default async function (payload: unknown): Promise<BatchView | { error: string } | FunctionError> {
  const batch = batchOf(payload);
  if (!batch) return { error: 'bad input: batch must look like batch-07' };
  return reportErrors('load-batch', async () => loadBatch(batch, await loadContext()));
}
