/**
 * Live-metric inventory + dim-variant validation.
 *
 * The DAC mapping resolves a classic key to ONE new key with a specific
 * `.By.<Dim>` suffix, but that exact variant may have no series on the
 * tenant while a sibling variant (same metric, different dimensions) does.
 * `preferPopulatedVariant` consults a tenant's live-metric inventory
 * (`live-metrics.json`, produced by `discover-metrics`) and, ONLY when the
 * mapped key has zero series, swaps in the most-populated sibling.
 *
 * Conservative by design: a populated mapping is never second-guessed — we
 * only repair the empty-variant case. This precisely fixes the verified
 * nic55601 bug (`…DatabaseConnections.By.DBClusterIdentifier` = 0 series →
 * `…By.DBInstanceIdentifier` = 109) without touching mappings that work.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface LiveMetricsIndex {
  /** metric.key → series count (only keys with ≥1 series are present). */
  byKey: Map<string, number>;
  /** base (`cloud.aws.<svc>.<Metric>`, i.e. up to `.By.`) → variant keys. */
  byBase: Map<string, string[]>;
  /**
   * metric.key → distinct `dt.smartscape_source.id`: the resources a variant
   * covers. Absent in inventories written before 2026-10-27.
   */
  entities?: Map<string, number>;
}

interface LiveMetricsFile {
  metrics: Record<string, number>;
  entities?: Record<string, number>;
}

/** Strip the `.By.<Dim>[.<Dim>…]` suffix, leaving `cloud.aws.<svc>.<Metric>`. */
export function metricBase(key: string): string {
  const idx = key.indexOf('.By.');
  return idx >= 0 ? key.slice(0, idx) : key;
}

export async function loadLiveMetrics(path: string): Promise<LiveMetricsIndex> {
  const file = JSON.parse(await readFile(path, 'utf8')) as LiveMetricsFile;
  const byKey = new Map<string, number>();
  const byBase = new Map<string, string[]>();
  for (const [key, count] of Object.entries(file.metrics ?? {})) {
    if (!count || count <= 0) continue;
    byKey.set(key, count);
    const base = metricBase(key);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(key);
  }
  const entities = file.entities ? new Map(Object.entries(file.entities)) : undefined;
  return { byKey, byBase, entities };
}

/**
 * Resolve `<tenantDir>/live-metrics.json` if it exists, else undefined. Lets
 * the dashboard-pipeline commands opt into dim-validation automatically when
 * the tenant has been inventoried (`discover-metrics`), and stay unchanged
 * otherwise. Pass the result straight to `loadRecipeIndex({ liveMetricsPath })`.
 */
export function liveMetricsPathIfPresent(tenantDir: string | undefined): string | undefined {
  if (!tenantDir) return undefined;
  const p = join(tenantDir, 'live-metrics.json');
  return existsSync(p) ? p : undefined;
}

export interface VariantPreference {
  /** The key to use (possibly the same as the input). */
  key: string;
  /** True if we swapped to a different, populated variant. */
  overrode: boolean;
  /** When overrode: the original (empty) key. */
  from?: string;
  /** Series count of the chosen key (0 if not in inventory at all). */
  count: number;
}

/**
 * Minimum series a replacement variant must have before we swap to it. An
 * override is only ever considered when our own key has NO series, so the
 * comparison is "a variant with no data" vs "a variant with some" — and at the
 * default of 1, any populated sibling wins.
 *
 * This was 2, on the reasoning that a single-series sibling might be one test
 * resource rather than the intended grain. In practice that preserved panels
 * guaranteed to be empty, and reviewers corrected them by hand anyway — so the
 * caution cost more than it saved. Raise it (`--min-override-series`) to demand
 * stronger evidence; every override is warned about regardless.
 */
export const DEFAULT_MIN_OVERRIDE_SERIES = 1;

/**
 * Given a DAC/extra-resolved new key, return the key to actually use:
 *   - key has series → keep it (count reported).
 *   - key has NO series but a sibling (same base) has ≥ `minSeries` → swap to
 *     the highest-count sibling; ties break on fewest dimensions (simplest).
 *   - key has no series and no sibling clears the bar → keep it (caller still
 *     warns via mapped-no-recipe; we just couldn't confidently improve it).
 *
 * `minSeries` guards against swapping to a barely-populated variant when the
 * inventory is incomplete (see `DEFAULT_MIN_OVERRIDE_SERIES`).
 */
export function preferPopulatedVariant(
  index: LiveMetricsIndex,
  newKey: string,
  minSeries: number = DEFAULT_MIN_OVERRIDE_SERIES
): VariantPreference {
  const own = index.byKey.get(newKey);
  if (own && own > 0) return { key: newKey, overrode: false, count: own };

  const base = metricBase(newKey);
  const siblings = index.byBase.get(base);
  if (!siblings || siblings.length === 0) {
    return { key: newKey, overrode: false, count: 0 };
  }
  // Pick the most-populated sibling; tiebreak on fewest `.By.` dimensions.
  let best = siblings[0]!;
  for (const s of siblings) {
    const sc = index.byKey.get(s) ?? 0;
    const bc = index.byKey.get(best) ?? 0;
    if (sc > bc || (sc === bc && dimCount(s) < dimCount(best))) best = s;
  }
  const bestCount = index.byKey.get(best) ?? 0;
  // We only get here when OUR key has no series (a populated key returns above),
  // so the real choice is "a variant with no data" vs "a variant with some".
  // `minSeries` is the floor the replacement must clear; at the default of 1,
  // any populated sibling beats a dead key. Raising it demands more evidence.
  //
  // This used to default to 2, which preserved guaranteed-empty panels: reviewers
  // had to fix rds.Deadlocks.By.DBClusterIdentifier.Region.Role (absent from the
  // tenant) down to the 1-series `.By.DBClusterIdentifier` by hand, and the same
  // guard hid that dynamodb.SuccessfulRequestLatency.By.TableName has a
  // `.By.Operation.TableName` sibling carrying 248 series. Every override is
  // warned about and every asset is human-reviewed before publish, so offering
  // the populated variant is strictly more useful than offering nothing.
  if (best === newKey || bestCount < minSeries) {
    return { key: newKey, overrode: false, count: own ?? 0 };
  }
  return { key: best, overrode: true, from: newKey, count: bestCount };
}

function dimCount(key: string): number {
  const idx = key.indexOf('.By.');
  if (idx < 0) return 0;
  return key.slice(idx + 4).split('.').length;
}

/**
 * Statistic words classic bakes onto the end of a metric name
 * (`..._sum`, `..._count`). The polled metric carries the statistic separately.
 */
const TRAILING_STAT = /_(sum|avg|average|max|maximum|min|minimum|count|value)$/;

/** `http_code_target_5xx_count_sum_by_availability_zone` -> `httpcodetarget5xxcount` */
function squashClassicMetricName(metric: string): string[] {
  const out = new Set<string>();
  let m = metric.toLowerCase();
  const by = m.indexOf('_by_');
  if (by > 0) m = m.slice(0, by);
  out.add(m.replace(/_/g, ''));
  let stripped = m;
  // Classic sometimes stacks two (`..._count_sum`), so peel at most twice.
  for (let i = 0; i < 2 && TRAILING_STAT.test(stripped); i++) {
    stripped = stripped.replace(TRAILING_STAT, '');
    out.add(stripped.replace(/_/g, ''));
  }
  return [...out].filter(Boolean);
}

/**
 * Classic service segments the polled metrics spell differently, each the
 * namespace the DAC's own autodiscovered key uses. Measured 2026-11-17:
 * kinesis_data_streams GetRecords.Success = kinesis.GetRecords.Success on 150 of
 * 151 Lower and 88 of 88 Prod streams; aurora metrics are AWS/RDS metrics.
 */
const CLASSIC_SERVICE_ALIASES: Record<string, string[]> = {
  kinesis_data_streams: ['kinesis'],
  sage_maker_endpoints: ['sagemaker'],
  aurora: ['rds'],
};

/**
 * Find a live polled metric whose NAME matches a classic snake_case key, within
 * the same service namespace. Returns the live key or undefined.
 *
 * Evidence-based by construction: every candidate comes from the tenant's own
 * inventory, so a match is a metric that is demonstrably producing data. It is
 * still a name match, not a semantic one — callers must surface it for review.
 *
 * Metric names may contain a dot (`ClusterStatus.red`, `GetRecords.Success`);
 * classic folds it away (`cluster_statusred`). Measured 2026-11-17: es
 * ClusterStatus.red/yellow equal to classic on 86 of 86 Lower and 53 of 53 Prod
 * domains (red; yellow 79 of 86 and 53 of 53).
 *
 * Several dimensional variants can match; the one carrying the most data wins,
 * except where the variants measure different things. MWAA CPUUtilization by
 * {Cluster, Environment} is the scheduler/worker CPU, by {DatabaseRole,
 * Environment} the metadata database; classic names the one it means in a
 * `_by_<dims>` suffix (`cpu_utilization_by_database_role`). `dimsFrom` is the key
 * that suffix is read from, for a caller that stripped it before matching.
 */
export function matchLiveMetricByName(index: LiveMetricsIndex, classicKey: string, dimsFrom: string = classicKey): string | undefined {
  const m = /^(?:builtin:|ext:|dt\.)?cloud\.aws\.([a-z0-9_]+)\.(.+)$/.exec(classicKey);
  if (!m) return undefined;
  const service = m[1]!.toLowerCase();
  const services = new Set([service, ...(CLASSIC_SERVICE_ALIASES[service] ?? [])]);
  const wanted = new Set(squashClassicMetricName(m[2]!));
  if (wanted.size === 0) return undefined;

  const candidates: Array<{ key: string; series: number; dims: string[] }> = [];
  for (const [key, series] of index.byKey) {
    const p = /^cloud\.aws\.([a-z0-9_]+)\.([A-Za-z0-9_.]+?)(?:\.By\.(.*))?$/.exec(key);
    if (!p || !services.has(p[1]!.toLowerCase())) continue;
    if (!wanted.has(p[2]!.toLowerCase().replace(/[_.]/g, ''))) continue;
    const dims = (p[3] ?? '').split('.').filter(Boolean).map((d) => d.toLowerCase().replace(/_/g, ''));
    candidates.push({ key, series, dims });
  }
  if (candidates.length === 0) return undefined;
  const busiest = candidates.reduce((a, b) => (b.series > a.series ? b : a));

  // The dimensions classic names in a `_by_<dims>` suffix, squashed (`databaserole`).
  const by = /_by_(.+)$/.exec(dimsFrom.toLowerCase());
  const classicDims = by ? by[1]!.replace(/_/g, '') : '';
  if (!classicDims) return busiest.key;
  const named = (c: { dims: string[] }) => c.dims.filter((d) => d.length >= 3 && classicDims.includes(d)).length;
  const preferred = candidates.reduce((a, b) => (named(b) > named(a) || (named(b) === named(a) && b.series > a.series) ? b : a));
  // A finer variant of the busiest one (its dimensions plus more, e.g. ALB
  // By.AvailabilityZone.LoadBalancer over By.LoadBalancer) is the same
  // measurement, collected in far fewer accounts (Prod: 3 vs 192). Keep the busiest
  // there; the rewriter's dimension passes settle the split as before.
  if (named(preferred) <= named(busiest) || busiest.dims.every((d) => preferred.dims.includes(d))) return busiest.key;
  return preferred.key;
}
