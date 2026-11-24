/**
 * reconcile-alert-releases — bring the release app's log onto the `alerts`
 * sheet. Reads the business events the app wrote (provider cct.alert-release)
 * and, per alert, writes the latest outcome:
 *   published / recorded → status promoted, decision Published, promoted_at
 *   rollback             → status rolled-back, decision Needs Review
 *   a later skip/failure → reasons ("release: …")
 * Only rows already on the sheet are written. Idempotent.
 *
 * Default prints the updates; --apply writes the sheet.
 * Scopes: storage:bizevents:read (+ storage:buckets:read).
 */

import { parseReleaseRecords, releaseLogQuery, sheetUpdatesFrom, type SheetUpdate } from '../lib/release-log.ts';
import { ALERTS_SHEET, readRows, upsertRows, type TrackerRow } from '../lib/tracker-xlsx.ts';
import { DqlClient, type DqlResult } from '../dynatrace/dql.ts';

export interface ReconcileArgs {
  baseUrl: string;
  token: string;
  trackerPath: string;
  sinceIso: string;
  apply: boolean;
}

export interface ReconcileDeps {
  query?: (dql: string) => Promise<DqlResult>;
  readSheet?: (path: string) => Promise<Map<string, Record<string, string>>>;
  writeSheet?: (rows: TrackerRow[]) => Promise<void>;
}

export const RECONCILE_DEFAULT_SINCE = '2026-11-24';

export async function runReconcileReleases(
  args: ReconcileArgs,
  deps: ReconcileDeps = {},
): Promise<{ updates: SheetUpdate[]; notOnSheet: string[] }> {
  const query =
    deps.query ??
    ((dql: string) => new DqlClient({ baseUrl: args.baseUrl, token: args.token, pollBudgetMs: 300_000 }).query({ query: dql, maxResultRecords: 100_000 }));
  const records = (await query(releaseLogQuery({ sinceIso: args.sinceIso }))).records;
  const updates = sheetUpdatesFrom(parseReleaseRecords(records));

  const onSheet = await (deps.readSheet ?? ((p: string) => readRows(p, ALERTS_SHEET)))(args.trackerPath);
  const rows: TrackerRow[] = [];
  const notOnSheet: string[] = [];
  for (const u of updates) {
    if (!onSheet.has(u.asset_id)) {
      notOnSheet.push(u.asset_id);
      continue;
    }
    // `name` stays undefined so upsertRows leaves the sheet's name as it is.
    rows.push({ asset_type: 'anomaly-detector', ...u } as TrackerRow);
  }

  console.log(`${updates.length} alert(s) in the release log since ${args.sinceIso}; ${rows.length} on the sheet.`);
  for (const r of rows) {
    console.log(`  ${r.asset_id}  ${r.status ?? '-'}  ${r.decision ?? ''}  ${r.promoted_at ?? ''}  ${r.reasons ?? ''}`);
  }
  if (notOnSheet.length) console.log(`Not on the sheet (left alone): ${notOnSheet.join(', ')}`);

  if (args.apply && rows.length) {
    await (deps.writeSheet ?? (async (r: TrackerRow[]) => void (await upsertRows(args.trackerPath, r, ALERTS_SHEET))))(rows);
    console.log(`Wrote ${rows.length} row(s) to the alerts sheet.`);
  } else if (!args.apply) {
    console.log('Prepare only: nothing written. Add --apply to write the sheet.');
  }
  return { updates, notOnSheet };
}
