import { listBatches, type BatchRef } from '../../../tools/src/lib/alert-release.ts';
import { reportErrors, type FunctionError } from '../../../tools/src/lib/function-error.ts';
import { loadContext } from './connection.ts';

/** Every review batch notebook, by number. */
export default async function (): Promise<BatchRef[] | FunctionError> {
  return reportErrors('list-batches', async () => listBatches(await loadContext()));
}
