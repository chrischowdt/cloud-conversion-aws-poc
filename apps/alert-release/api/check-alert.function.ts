import { checkAlert, type CheckResult } from '../../../tools/src/lib/alert-release.ts';
import { batchAndId, loadContext } from './connection.ts';

/** Run every publish check for one alert; when it passes, return the signed change. Writes no alert. */
export default async function (payload: unknown): Promise<CheckResult> {
  const input = batchAndId(payload);
  if (!input) return { result: 'skipped', gate: 'bad input', reasons: ['bad input'] };
  return checkAlert(input.batch, input.objectId, await loadContext());
}
