/**
 * migrate-offset-detectors — give alerts that were published before 2026-12-15
 * the query offset a publish now sets (NEW_DATA_QUERY_OFFSET, 10 minutes).
 *
 * Data from the new AWS integration reaches Davis about 5 minutes later than
 * classic did, so an alert that fires on a short window (3 bad minutes out of 5)
 * never fills it without the offset. Publishing sets it since 2026-12-15; this
 * command fixes the alerts already published without it.
 *
 * Selection: exactly the alerts --ids names. Each one is changed only when its
 * query reads AWS metrics (a `cloud.aws.` key) and its offset is unset or lower;
 * the only field written is `executionSettings.queryOffset`. Everything else
 * (query, event fields, threshold, enabled, the user it runs as) is written back
 * as it is live.
 *
 * PREPARE (default) reads and writes `migration/detector-offset/prepare/<stamp>/
 * {report.md,plan.json}`. --apply --allow-env <connected env-id> plans again from
 * fresh reads, then per alert: re-read and skip if anything changed since
 * planning → snapshot `apply/<stamp>/pre/<id>.json` → PUT with that re-read's
 * updateToken (a 5xx or no answer is settled by ONE re-read, never re-sent; any
 * 401/403 stops the run) → re-read and check the offset landed and nothing else
 * the alert does changed. No workbook write.
 *
 * Undo: a release-app or CLI rollback takes the offset away again with the rest
 * of the publish (restoreValue). To take only the offset away, put the pre/
 * snapshot's executionSettings back by hand.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  assertAllowedEnv,
  detectorValuesEqual,
  diffOutsidePublishedParts,
  isAuthFailure,
  NEW_DATA_QUERY_OFFSET,
  publishedPartsEqual,
  queryOffsetOf,
  readsAwsMetrics,
  withQueryOffset,
} from '../lib/detector-publish.ts';
import { detectorQuery } from '../lib/detector-value.ts';
import { SettingsApiError, SettingsClient, type SettingsObject } from '../dynatrace/settings.ts';
import { errText } from './migrate-promote-detectors.ts';

export interface OffsetDetectorsArgs {
  outDir: string;
  baseUrl: string;
  token: string;
  /** The alerts to change. Required: there is no "every alert" mode. */
  ids: string[];
  apply?: boolean;
  allowEnv?: string;
}

/** The Settings calls the command makes; a fake in tests. */
export interface OffsetSettings {
  getObject(id: string): Promise<SettingsObject>;
  putObject(id: string, body: { value: Record<string, unknown>; updateToken?: string; schemaVersion?: string }): Promise<void>;
}

export interface OffsetDeps {
  settings: OffsetSettings;
  now: () => Date;
  log: (line: string) => void;
}

export type OffsetPlan =
  | { action: 'set'; before?: number; after: number; value: Record<string, unknown> }
  | { action: 'leave'; reason: string };

/** What to do with one alert's live value. Pure. */
export function planOffset(live: Record<string, unknown>, minutes = NEW_DATA_QUERY_OFFSET): OffsetPlan {
  const query = detectorQuery(live);
  if (!query?.trim()) return { action: 'leave', reason: 'it has no query' };
  if (!readsAwsMetrics(query)) return { action: 'leave', reason: 'its query reads no AWS metric' };
  const before = queryOffsetOf(live);
  if ((before ?? 0) >= minutes) return { action: 'leave', reason: `it already waits ${before} minutes` };
  return { action: 'set', ...(before === undefined ? {} : { before }), after: minutes, value: withQueryOffset(live, minutes) };
}

export interface OffsetItem {
  objectId: string;
  title: string;
  result: 'set' | 'would set' | 'left' | 'skipped' | 'not attempted';
  before?: number;
  after?: number;
  notes: string[];
}

const titleOf = (v: Record<string, unknown> | undefined, id: string): string => (typeof v?.title === 'string' && v.title.trim() ? v.title : id);
const stampOf = (d: Date): string => d.toISOString().replace(/[:.]/g, '-');

/** The offset landed, and the query and event fields are what they were. */
function landed(stored: Record<string, unknown>, sent: Record<string, unknown>): boolean {
  return queryOffsetOf(stored) === queryOffsetOf(sent) && publishedPartsEqual(stored, sent);
}

export async function runOffsetDetectors(args: OffsetDetectorsArgs, deps?: Partial<OffsetDeps>): Promise<OffsetItem[]> {
  if (!args.ids?.length) throw new Error('--ids is required: name the alerts to change (a comma-separated list).');
  const apply = args.apply === true;
  assertAllowedEnv(args.baseUrl, args.allowEnv, apply);
  const d: OffsetDeps = {
    settings: deps?.settings ?? new SettingsClient({ baseUrl: args.baseUrl, token: args.token }),
    now: deps?.now ?? (() => new Date()),
    log: deps?.log ?? ((line) => console.log(line)),
  };
  const started = d.now();
  const runDir = join(args.outDir, 'migration', 'detector-offset', apply ? 'apply' : 'prepare', stampOf(started));
  await mkdir(runDir, { recursive: true });

  const items: OffsetItem[] = [];
  let stopped: unknown;
  for (const id of args.ids) {
    const item: OffsetItem = { objectId: id, title: id, result: 'not attempted', notes: [] };
    items.push(item);
    if (stopped) {
      item.notes.push('not attempted: the run stopped at an HTTP 401/403 before this alert.');
      continue;
    }
    stopped = await one(id, item, apply, runDir, d);
  }

  await writeFile(join(runDir, 'plan.json'), JSON.stringify({ apply, minutes: NEW_DATA_QUERY_OFFSET, startedAt: started.toISOString(), items }, null, 2) + '\n');
  await writeFile(join(runDir, 'report.md'), report(items, apply, started));
  const count = (r: OffsetItem['result']) => items.filter((i) => i.result === r).length;
  d.log(
    apply
      ? `${count('set')} set, ${count('left')} left as they are, ${count('skipped')} skipped, ${count('not attempted')} not attempted. Report: ${runDir}`
      : `PREPARE: ${count('would set')} would get a ${NEW_DATA_QUERY_OFFSET}-minute offset, ${count('left')} left, ${count('skipped')} skipped. Nothing written. Report: ${runDir}`,
  );
  if (stopped) throw new Error(`stopped: a read or write was refused (${errText(stopped)}). Check the token, then run again.`);
  return items;
}

/** One alert. Returns the error that should stop the run (401/403), if any. */
async function one(id: string, item: OffsetItem, apply: boolean, runDir: string, d: OffsetDeps): Promise<unknown> {
  const skip = (note: string, stop?: unknown) => {
    item.result = 'skipped';
    item.notes.push(note);
    d.log(`  - ${id} (${item.title}): ${note}`);
    return stop;
  };

  let live: SettingsObject;
  try {
    live = await d.settings.getObject(id);
  } catch (e) {
    if (isAuthFailure(e)) {
      item.result = 'not attempted';
      item.notes.push(`the read was refused: ${errText(e)}`);
      return e;
    }
    if (e instanceof SettingsApiError && e.status === 404) return skip('the alert no longer exists (HTTP 404).');
    return skip(`the alert could not be read: ${errText(e)}`);
  }
  const value = live.value ?? {};
  item.title = titleOf(value, id);
  const plan = planOffset(value);
  if (plan.action === 'leave') {
    item.result = 'left';
    item.notes.push(`left as it is: ${plan.reason}.`);
    d.log(`  = ${id} (${item.title}): ${plan.reason}`);
    return undefined;
  }
  item.before = plan.before;
  item.after = plan.after;
  if (!apply) {
    item.result = 'would set';
    d.log(`  ~ ${id} (${item.title}): would wait ${plan.after} minutes (now ${plan.before ?? 'none'})`);
    return undefined;
  }

  // Locked to a fresh read: a change made since planning is never overwritten.
  let fresh: SettingsObject;
  try {
    fresh = await d.settings.getObject(id);
  } catch (e) {
    if (isAuthFailure(e)) return skip(`not written: the re-read was refused: ${errText(e)}`, e);
    return skip(`not written: the re-read failed: ${errText(e)}`);
  }
  if (!detectorValuesEqual(fresh.value ?? {}, value)) return skip('not written: the alert changed between planning and the write; run again.');

  await mkdir(join(runDir, 'pre'), { recursive: true });
  await writeFile(join(runDir, 'pre', `${id}.json`), JSON.stringify({ objectId: id, takenAt: d.now().toISOString(), value }, null, 2) + '\n');

  const schemaVersion = typeof fresh.schemaVersion === 'string' ? fresh.schemaVersion : undefined;
  const updateToken = typeof fresh.updateToken === 'string' ? fresh.updateToken : undefined;
  if (!updateToken) return skip('not written: the read carried no updateToken, so the write could not be locked to it.');
  let stored: Record<string, unknown> | undefined;
  try {
    await d.settings.putObject(id, { value: plan.value, updateToken, schemaVersion });
  } catch (e) {
    if (isAuthFailure(e)) return skip(`not written: the write was refused: ${errText(e)}`, e);
    if (e instanceof SettingsApiError && e.status < 500) {
      const why = e.status === 409 ? ' (the alert changed between the re-read and the write)' : '';
      return skip(`not written: the write was refused${why}: ${errText(e)}`);
    }
    // No answer, or a 5xx: it may have landed. Settled by one read, never re-sent.
    const noAnswer = e instanceof SettingsApiError ? `the write got a server error (${errText(e)})` : `the write got no answer (${errText(e)})`;
    try {
      stored = (await d.settings.getObject(id)).value ?? {};
    } catch (e2) {
      return skip(`${noAnswer} and the re-read failed too (${errText(e2)}); whether it landed is unknown. Re-read the alert before running again.`, isAuthFailure(e2) ? e2 : undefined);
    }
    if (!landed(stored, plan.value)) return skip(`not written: ${noAnswer} and a re-read shows it did not land.`);
    item.notes.push(`${noAnswer}, but a re-read shows it landed.`);
  }

  let stop: unknown;
  if (!stored) {
    try {
      stored = (await d.settings.getObject(id)).value ?? {};
    } catch (e) {
      item.notes.push(`the re-read after the write failed (${errText(e)}), so the stored value was not checked.`);
      if (isAuthFailure(e)) stop = e;
    }
  }
  if (stored) {
    if (!landed(stored, plan.value)) {
      item.notes.push(`the re-read does not show what was written (offset ${queryOffsetOf(stored) ?? 'none'}); check the alert.`);
    }
    const elsewhere = diffOutsidePublishedParts(plan.value, stored).filter((p) => p !== 'executionSettings.queryOffset');
    if (elsewhere.length) item.notes.push(`the server also changed ${elsewhere.join(', ')} (not written by this command).`);
  }
  item.result = 'set';
  d.log(`  ✓ ${id} (${item.title}): waits ${plan.after} minutes (was ${plan.before ?? 'none'})${item.notes.length ? ` — ${item.notes.join(' ')}` : ''}`);
  return stop;
}

function report(items: OffsetItem[], apply: boolean, started: Date): string {
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [
    `# Query offset for published alerts — ${apply ? 'APPLY' : 'PREPARE (nothing written)'}`,
    '',
    `Run ${started.toISOString()}. Alerts on AWS metrics get a ${NEW_DATA_QUERY_OFFSET}-minute query offset when theirs is unset or lower; nothing else changes.`,
    '',
    '| Alert | Result | Offset before | Offset after | Notes |',
    '|---|---|---|---|---|',
    ...items.map((i) => `| ${cell(i.title)}<br>\`${i.objectId}\` | ${i.result} | ${i.before ?? (i.after ? 'none' : '')} | ${i.after ?? ''} | ${cell(i.notes.join(' '))} |`),
    '',
  ];
  return lines.join('\n');
}
