import { rollbackAlert, type RollbackResult } from '../../../tools/src/lib/alert-release.ts';
import { reportErrors, type FunctionError } from '../../../tools/src/lib/function-error.ts';
import { batchAndId, loadContext } from './connection.ts';

/** Put back what the app's own latest publish of this alert replaced. */
export default async function (payload: unknown): Promise<RollbackResult | FunctionError> {
  const input = batchAndId(payload);
  if (!input) return { result: 'refused', reason: 'bad input' };
  return reportErrors('rollback-alert', async () => rollbackAlert(input.batch, input.objectId, await loadContext()));
}
