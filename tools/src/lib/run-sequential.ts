/**
 * run-sequential — how the release app's pages drive a batch: one server
 * function call per alert, in order, each result reported as it lands. The
 * first result carrying `stop` (the app's token was refused) ends the run, so
 * no further alerts are attempted. A call that throws (a network error) is
 * reported as `{ error }` and the run goes on.
 */

export async function runSequential<T extends object>(
  items: string[],
  call: (id: string) => Promise<T & { stop?: true }>,
  onEach: (id: string, result: T | { error: string }) => void,
): Promise<'done' | 'stopped'> {
  for (const id of items) {
    let result: (T & { stop?: true }) | { error: string };
    try {
      result = await call(id);
    } catch (e) {
      result = { error: e instanceof Error ? e.message : String(e) };
    }
    onEach(id, result);
    if ('stop' in result && result.stop) return 'stopped';
  }
  return 'done';
}
