import { listBatches, type BatchRef } from '../../../tools/src/lib/alert-release.ts';
import { loadContext } from './connection.ts';

/** Every review batch notebook, by number. */
export default async function (): Promise<BatchRef[]> {
  return listBatches(await loadContext());
}
