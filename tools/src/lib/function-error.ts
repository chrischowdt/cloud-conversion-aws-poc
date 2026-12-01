/**
 * The Dynatrace JS runtime answers every app function that throws with the
 * same "Execution crashed / Uncaught error" and drops the message, so the
 * release app's own errors ("the service user connection setting is missing …", an HTTP 403
 * from a tenant API) never reached the screen. The functions catch instead and
 * return the message in this shape; the UI turns it back into an error.
 * Node-free: the app imports it.
 */
export interface FunctionError {
  functionError: string;
}

const MAX_MESSAGE = 1000;

export function isFunctionError(v: unknown): v is FunctionError {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    && typeof (v as { functionError?: unknown }).functionError === 'string';
}

/** Run a function body; a throw becomes `{ functionError }`, also logged for the runtime's own logs. */
export async function reportErrors<T>(
  name: string,
  run: () => Promise<T>,
  log: (line: string) => void = (line) => console.error(line),
): Promise<T | FunctionError> {
  try {
    return await run();
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    const message = (raw || `${name} failed with no message`).slice(0, MAX_MESSAGE);
    log(`${name} failed: ${message}`);
    return { functionError: message };
  }
}
