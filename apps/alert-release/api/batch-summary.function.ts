import { batchSummaries, type BatchSummary } from '../../../tools/src/lib/alert-release.ts';
import { reportErrors, type FunctionError } from '../../../tools/src/lib/function-error.ts';
import { loadContext } from './connection.ts';

/** Every batch's progress for the batch list: counts from the review cards and the release log, last activity, owner. */
export default async function (): Promise<BatchSummary[] | FunctionError> {
  return reportErrors('batch-summary', async () => batchSummaries(await loadContext()));
}
