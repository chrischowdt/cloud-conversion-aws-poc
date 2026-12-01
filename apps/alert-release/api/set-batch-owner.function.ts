import { setBatchOwner } from '../../../tools/src/lib/alert-release.ts';
import type { BatchOwner } from '../../../tools/src/lib/release-log.ts';
import { reportErrors, type FunctionError } from '../../../tools/src/lib/function-error.ts';
import { loadContext } from './connection.ts';

/** Record who looks after a batch. Writes one release-log business event; no alert or setting changes. */
export default async function (payload: unknown): Promise<{ owner?: BatchOwner } | FunctionError> {
  const p = (payload ?? {}) as { batch?: unknown; owner?: unknown };
  return reportErrors('set-batch-owner', async () => setBatchOwner(p.batch as string, p.owner as string, await loadContext()));
}
