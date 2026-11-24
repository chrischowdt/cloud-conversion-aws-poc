import { alertHealth } from '../../../tools/src/lib/alert-release.ts';
import { batchAndId, loadContext } from './connection.ts';

/** Events since publishing against the same span before, entities, run errors, and the noise flags. */
export default async function (payload: unknown): Promise<Awaited<ReturnType<typeof alertHealth>> | { error: string }> {
  const input = batchAndId(payload);
  if (!input) return { error: 'bad input' };
  try {
    return await alertHealth(input.batch, input.objectId, await loadContext());
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}
