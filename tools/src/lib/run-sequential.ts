/**
 * run-sequential — how the release app's pages drive a batch: one server
 * function call per alert, each result reported as it lands. `runLimited`
 * keeps up to `limit` calls in flight; `runSequential` is the one-at-a-time
 * case. The first result carrying `stop` (the app's token was refused) ends
 * the run: no further calls start, and the ones already in flight are still
 * reported. A call that throws (a network error) is reported as `{ error }`
 * and the run goes on.
 */

export async function runLimited<T extends object>(
  items: string[],
  limit: number,
  call: (id: string) => Promise<T & { stop?: true }>,
  onEach: (id: string, result: T | { error: string }) => void,
  onStart?: (id: string) => void,
): Promise<'done' | 'stopped'> {
  let next = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && next < items.length) {
      const id = items[next++]!;
      onStart?.(id);
      let result: (T & { stop?: true }) | { error: string };
      try {
        result = await call(id);
      } catch (e) {
        result = { error: e instanceof Error ? e.message : String(e) };
      }
      onEach(id, result);
      if ('stop' in result && result.stop) stopped = true;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return stopped ? 'stopped' : 'done';
}

export function runSequential<T extends object>(
  items: string[],
  call: (id: string) => Promise<T & { stop?: true }>,
  onEach: (id: string, result: T | { error: string }) => void,
  onStart?: (id: string) => void,
): Promise<'done' | 'stopped'> {
  return runLimited(items, 1, call, onEach, onStart);
}
