import { publishAlert, type PublishResult } from '../../../tools/src/lib/alert-release.ts';
import { loadContext } from './connection.ts';

/** Write one checked alert. Only a change check-alert signed in the last 30 minutes is accepted. */
export default async function (payload: unknown): Promise<PublishResult> {
  const signed = (payload ?? {}) as { signed?: unknown };
  if (!signed.signed) return { result: 'skipped', reason: 'bad input' };
  return publishAlert(signed.signed, await loadContext());
}
