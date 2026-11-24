/**
 * detector-value — reading a Davis anomaly detector's value. Split out of
 * detector-rewrite.ts (which pulls in the rewriter and its file-backed lookup
 * tables) so the release app can bundle it.
 */

export interface AnalyzerInput {
  key?: string;
  value?: string;
}

/** One change a rewrite or publish makes to an event-template property. */
export interface EventTemplateChange {
  field: string;
  before: string;
  after: string;
}

export function findInput(inputs: AnalyzerInput[], key: string): AnalyzerInput | undefined {
  return inputs.find((i) => i && i.key === key);
}

/**
 * The input that holds the detector's DQL. The Settings schema has stored it
 * under TWO keys: `query` and `query.expression`. Measured on nic55601 across
 * 1,605 detectors: `query` 828, `query.expression` 777 — so reading only the
 * first silently dropped ~464 AWS detectors from the rewriter and the stager
 * (they showed up in the scan, which accepts any DQL-looking input, but were
 * never converted or staged, and nothing reported the gap).
 *
 * Exact keys only: `query.filterSegments[0].id` is a segment id, not DQL.
 * `query` wins if a detector somehow carries both.
 */
export function findQueryInput(inputs: AnalyzerInput[]): AnalyzerInput | undefined {
  return findInput(inputs, 'query') ?? findInput(inputs, 'query.expression');
}

/** Pull the DQL query string out of a detector value, if present. */
export function detectorQuery(value: Record<string, unknown>): string | undefined {
  const analyzer = value?.analyzer as { input?: AnalyzerInput[] } | undefined;
  const inputs = Array.isArray(analyzer?.input) ? analyzer!.input! : [];
  const q = findQueryInput(inputs)?.value;
  return typeof q === 'string' ? q : undefined;
}
