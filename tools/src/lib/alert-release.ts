/**
 * alert-release — the release app's logic (apps/alert-release): list the review
 * batches, show each alert's state, and (later parts) check, publish and roll
 * back one alert, and report its health.
 *
 * All tenant I/O comes in through `ReleaseCtx`, so this runs the same in tests
 * (fakes), in the app's server functions (clients built with the service
 * user's token) and in Node. No Node imports: the app bundles it.
 *
 * Sources of truth: approvals from the review cards (`approvalFromCard`, synced
 * from the sheet), the live alert from the Settings API, drift and the app's own
 * writes from the audit log, who-clicked from the release log.
 */

import { approvalFromCard, headerSyncedAt, queryHash, type Approval } from './approval-sync.ts';
import { auditEventsQuery, ownerDrift, parseAuditRecords, type AuditEvent } from './audit-drift.ts';
import { findApprovedTile, publishedPartsEqual } from './detector-publish.ts';
import { parseReviewQuery } from './detector-notebook-read.ts';
import { detectorQuery } from './detector-value.ts';
import { parseReleaseRecords, releaseLogQuery, type ReleaseEntry } from './release-log.ts';
import type { NoiseThresholds } from './health-flags.ts';
import type { DqlResult } from '../dynatrace/dql.ts';
import type { DocumentClient } from '../dynatrace/document.ts';
import { SettingsApiError, type SettingsClient } from '../dynatrace/settings.ts';

export const BATCH_NAME_PREFIX = '[MIGRATION REVIEW] AWS alerts — batch-';
const IN_PROGRESS_MS = 30 * 60_000;
const LIVE_READ_CONCURRENCY = 5;

export interface ReleaseCtx {
  settings: Pick<SettingsClient, 'getObject' | 'putObject'>;
  documents: Pick<DocumentClient, 'listAllDocuments' | 'getDocumentFull'>;
  /** Run DQL; `windowMs` sets the default timeframe to the last `windowMs` (queries with their own from: ignore it). */
  dql: (query: string, windowMs?: number) => Promise<DqlResult>;
  ingest: (events: Array<Record<string, unknown>>) => Promise<void>;
  appUserId: string;
  signingSecret: string;
  tenant: string;
  appVersion: string;
  baseUrl: string;
  operator: { id: string; name: string };
  thresholds: NoiseThresholds;
  now: () => Date;
  /** Per-call budget for a check, under the runtime's 120 s. Default 100 s. */
  deadlineMs?: number;
}

export interface BatchRef {
  batch: string;
  notebookId: string;
  createdTime: string;
  problem?: string;
}

export type AlertState = 'not-approved' | 'ready' | 'published' | 'rolled-back' | 'changed-by-owner' | 'missing';

export interface AlertRow {
  objectId: string;
  title: string;
  approval: Approval;
  state: AlertState;
  reason?: string;
  lastAction?: ReleaseEntry;
  settingsUrl: string;
  cardUrl: string;
}

export interface BatchView {
  ref: BatchRef;
  syncedAt?: string;
  alerts: AlertRow[];
  inProgressBy?: { name: string; since: string };
}

type Section = { id?: string; type?: string; markdown?: string; state?: { input?: { value?: string } } };

export function settingsUrl(baseUrl: string, objectId: string): string {
  return `${baseUrl}/ui/apps/dynatrace.settings/settings/builtin:davis.anomaly-detectors?objectId=${encodeURIComponent(objectId)}`;
}

export function cardUrl(baseUrl: string, notebookId: string, objectId: string): string {
  return `${baseUrl}/ui/apps/dynatrace.notebooks/notebook/${notebookId}#review-${objectId}`;
}

export async function listBatches(ctx: ReleaseCtx): Promise<BatchRef[]> {
  const docs = await ctx.documents.listAllDocuments({ filter: `type == 'notebook' and name starts-with '${BATCH_NAME_PREFIX}'` });
  const byBatch = new Map<string, Array<{ id: string; createdTime: string }>>();
  for (const d of docs) {
    const m = /batch-(\d+)$/.exec(String(d.name ?? '').trim());
    if (!m || !String(d.name).startsWith(BATCH_NAME_PREFIX)) continue;
    const batch = `batch-${m[1]}`;
    const createdTime = String((d.modificationInfo as { createdTime?: string } | undefined)?.createdTime ?? '');
    (byBatch.get(batch) ?? byBatch.set(batch, []).get(batch)!).push({ id: d.id, createdTime });
  }
  return [...byBatch]
    .map(([batch, list]) => {
      const ref: BatchRef = { batch, notebookId: list[0]!.id, createdTime: list[0]!.createdTime };
      if (list.length > 1) ref.problem = `two notebooks named ${batch} (${list.map((l) => l.id).join(', ')}); rename or delete the extra one`;
      return ref;
    })
    .sort((a, b) => Number(a.batch.slice(6)) - Number(b.batch.slice(6)));
}

/** The batch's notebook, or a ref carrying why it can't be used. */
export async function batchRef(batch: string, ctx: ReleaseCtx): Promise<BatchRef> {
  const ref = (await listBatches(ctx)).find((b) => b.batch === batch);
  return ref ?? { batch, notebookId: '', createdTime: '', problem: `no notebook named ${BATCH_NAME_PREFIX}${batch.slice(6)}` };
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

const queryOf = (v: Record<string, unknown> | undefined): string | undefined => (v ? detectorQuery(v)?.trim() : undefined);

/**
 * The live alert still holds the app's latest publish: the app user's latest
 * query-changing write is not a rollback (its result is not what an earlier app
 * write replaced) and live has its query and event fields.
 */
export function appPublishIsLive(events: AuditEvent[], appUserId: string, liveValue: Record<string, unknown>): boolean {
  const ours = events.filter((e) => e.userId === appUserId && e.type === 'UPDATE' && e.after && queryOf(e.before) !== queryOf(e.after));
  const last = ours[ours.length - 1];
  if (!last) return false;
  const isRollback = ours.slice(0, -1).some((e) => queryOf(e.before) === queryOf(last.after));
  return !isRollback && publishedPartsEqual(liveValue, last.after!);
}

function approvalReason(a: Approval): string {
  switch (a.state) {
    case 'not-synced':
      return `not synced from the tracker (the card says "${a.status}"); the migration team runs the sync before a release day`;
    case 'not-approved':
      return `the tracker says "${a.decision}"`;
    case 'edited-after-approval':
      return `the query was edited after the approval of ${a.syncedAt}; it waits for the next sync`;
    default:
      return '';
  }
}

/** When drift starts counting: the batch notebook's creation, or a later owner-change sign-off. */
export function driftSince(createdTime: string, approval: Approval): string {
  const signed = approval.state === 'approved' ? approval.ownerChangeReviewedAt : undefined;
  return signed && Date.parse(signed) > Date.parse(createdTime) ? signed : createdTime;
}

export function ownerChangeReason(at: string, by?: string): string {
  return `changed by ${by ?? 'someone'} on ${at.slice(0, 10)} after it was staged; a reviewer can check the approved query against that version and sign it off ("Owner change reviewed")`;
}

/** One card's approval and tile query, by alert id. */
export async function cardsOf(sections: Section[], objectIds: string[]): Promise<Map<string, { approval: Approval; approved?: string; title?: string }>> {
  const out = new Map<string, { approval: Approval; approved?: string; title?: string }>();
  for (const id of objectIds) {
    const card = sections.find((s) => s.id === `review-${id}`)?.markdown ?? '';
    const tile = findApprovedTile(sections, id);
    const approved = 'error' in tile ? undefined : parseReviewQuery(tile.value).query;
    const approval = approvalFromCard(card, await queryHash(approved ?? ''));
    const md = sections.find((s) => s.id === `md-${id}`)?.markdown ?? '';
    const title = /—\s*(.+)$/m.exec(md.split('\n')[0] ?? '')?.[1]?.trim();
    out.set(id, { approval, approved, title });
  }
  return out;
}

export function reviewIdsOf(sections: Section[]): string[] {
  return sections.filter((s) => typeof s.id === 'string' && s.id.startsWith('review-')).map((s) => s.id!.slice('review-'.length));
}

export function contentSections(raw: unknown): Section[] {
  const c = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  return ((c as { sections?: Section[] } | undefined)?.sections ?? []) as Section[];
}

export async function loadBatch(batch: string, ctx: ReleaseCtx): Promise<BatchView> {
  const ref = await batchRef(batch, ctx);
  if (ref.problem) return { ref, alerts: [] };

  const full = await ctx.documents.getDocumentFull(ref.notebookId, true);
  const sections = contentSections(full.content);
  const ids = reviewIdsOf(sections);
  const header = sections.find((s) => typeof s.id === 'string' && s.id.startsWith('hdr-'))?.markdown ?? '';
  if (!ids.length) return { ref, syncedAt: headerSyncedAt(header), alerts: [] };

  const cards = await cardsOf(sections, ids);
  const lives = await mapLimit(ids, LIVE_READ_CONCURRENCY, async (id) => {
    try {
      return (await ctx.settings.getObject(id)).value ?? {};
    } catch (e) {
      if (e instanceof SettingsApiError && e.status === 404) return undefined;
      throw e;
    }
  });
  const audit = parseAuditRecords((await ctx.dql(auditEventsQuery(ids, ref.createdTime))).records);
  const log = parseReleaseRecords((await ctx.dql(releaseLogQuery({ sinceIso: ref.createdTime, batch }))).records);

  const alerts: AlertRow[] = [];
  for (const [i, id] of ids.entries()) {
    const card = cards.get(id)!;
    const live = lives[i];
    const events = audit.filter((e) => e.objectId === id);
    const mine = log.filter((e) => e.objectId === id);
    const lastAction = mine[mine.length - 1];
    const row: AlertRow = {
      objectId: id,
      title: (typeof live?.title === 'string' && live.title.trim()) || card.title || id,
      approval: card.approval,
      state: 'ready',
      settingsUrl: settingsUrl(ctx.baseUrl, id),
      cardUrl: cardUrl(ctx.baseUrl, ref.notebookId, id),
    };
    if (lastAction) row.lastAction = lastAction;

    const liveQuery = live ? queryOf(live) : undefined;
    const lastDecisive = [...mine].reverse().find((e) => e.action === 'published' || e.action === 'recorded' || e.action === 'rollback');
    const loggedPublishIsLive =
      !!liveQuery && (lastDecisive?.action === 'published' || lastDecisive?.action === 'recorded') && lastDecisive.queryHash === (await queryHash(liveQuery));

    if (!live) {
      row.state = 'missing';
      row.reason = 'the alert no longer exists';
    } else if ((card.approved && liveQuery === card.approved.trim()) || loggedPublishIsLive || appPublishIsLive(events, ctx.appUserId, live)) {
      row.state = 'published';
    } else if (card.approval.state !== 'approved') {
      row.state = 'not-approved';
      row.reason = approvalReason(card.approval);
    } else {
      const drift = ownerDrift(events, driftSince(ref.createdTime, card.approval), ctx.appUserId);
      if (drift.drift) {
        row.state = 'changed-by-owner';
        row.reason = ownerChangeReason(drift.at, drift.by);
      } else if (lastDecisive?.action === 'rollback') {
        row.state = 'rolled-back';
        row.reason = lastDecisive.reason;
      }
    }
    alerts.push(row);
  }

  const now = ctx.now().getTime();
  const recentOther = [...log]
    .reverse()
    .find((e) => (e.action === 'checked' || e.action === 'published') && e.operatorId !== ctx.operator.id && now - Date.parse(e.at) <= IN_PROGRESS_MS);
  const view: BatchView = { ref, syncedAt: headerSyncedAt(header), alerts };
  if (recentOther) view.inProgressBy = { name: recentOther.operatorName, since: recentOther.at };
  return view;
}
