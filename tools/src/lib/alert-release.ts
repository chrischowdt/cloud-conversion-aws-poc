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

import { approvalFromCard, headerSyncedAt, queryHash, reviewerNotes, type Approval } from './approval-sync.ts';
import { auditEventsQuery, ownerDrift, parseAuditRecords, rollbackSource, type AuditEvent } from './audit-drift.ts';
import {
  detectorValuesEqual,
  findApprovedTile,
  hasPublishedValue,
  isAuthFailure,
  publishedPartsDiff,
  publishedPartsEqual,
  queryOffsetOf,
  restoreValue,
} from './detector-publish.ts';
import { STATUS_WINDOW_HOURS, eventsQuery, healthFlags, runStatus, statusQuery, type AlertHealth, type HealthFlag } from './health-flags.ts';
import { isEffectivelyEmpty, parseReviewQuery } from './detector-notebook-read.ts';
import { detectorQuery } from './detector-value.ts';
import { errText, runPublishGates, type GateOutcome } from './detector-gates.ts';
import { signPlan, verifyPlan, type SignedPlan } from './plan-signing.ts';
import {
  latestOwners,
  ownerText,
  parseReleaseRecords,
  releaseLogQuery,
  toBizEvent,
  toOwnerBizEvent,
  type BatchOwner,
  type ReleaseAction,
  type ReleaseEntry,
} from './release-log.ts';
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
  /** The service user an alert that runs as a person is switched to (GateCtx.fallbackActor). */
  fallbackActor?: string;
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
  /** The reviewer's notes: the sheet's, as the sync copied them, then any typed in the card. */
  notes?: string;
}

export interface BatchView {
  ref: BatchRef;
  syncedAt?: string;
  alerts: AlertRow[];
  inProgressBy?: { name: string; since: string };
}

type Section = { id?: string; type?: string; markdown?: string; state?: { input?: { value?: string } } };

/** The alert in the Settings app, through its open_settings intent (the form the Settings app itself links with). */
export function settingsUrl(baseUrl: string, objectId: string): string {
  const intent = {
    'settings.itemId': 'all-alerts',
    'settings.initParams': { 'dt.settings.object_id': objectId, 'dt.settings.schema_id': 'builtin:davis.anomaly-detectors' },
  };
  return `${baseUrl}/ui/intent/dynatrace.settings/open_settings#${encodeURIComponent(JSON.stringify(intent))}`;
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
export async function cardsOf(
  sections: Section[],
  objectIds: string[],
): Promise<Map<string, { approval: Approval; approved?: string; title?: string; notes?: string }>> {
  const out = new Map<string, { approval: Approval; approved?: string; title?: string; notes?: string }>();
  for (const id of objectIds) {
    const card = sections.find((s) => s.id === `review-${id}`)?.markdown ?? '';
    const tile = findApprovedTile(sections, id);
    const approved = 'error' in tile ? undefined : parseReviewQuery(tile.value).query;
    const approval = approvalFromCard(card, await queryHash(approved ?? ''));
    const md = sections.find((s) => s.id === `md-${id}`)?.markdown ?? '';
    const title = /—\s*(.+)$/m.exec(md.split('\n')[0] ?? '')?.[1]?.trim();
    out.set(id, { approval, approved, title, notes: reviewerNotes(card) });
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

  // The live reads and both log queries don't depend on each other: run them together.
  const [cards, lives, auditResult, logResult] = await Promise.all([
    cardsOf(sections, ids),
    mapLimit(ids, LIVE_READ_CONCURRENCY, async (id) => {
      try {
        return (await ctx.settings.getObject(id)).value ?? {};
      } catch (e) {
        if (e instanceof SettingsApiError && e.status === 404) return undefined;
        throw e;
      }
    }),
    ctx.dql(auditEventsQuery(ids, ref.createdTime)),
    ctx.dql(releaseLogQuery({ sinceIso: ref.createdTime, batch })),
  ]);
  const audit = parseAuditRecords(auditResult.records);
  const log = parseReleaseRecords(logResult.records);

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
    if (card.notes) row.notes = card.notes;

    const liveQuery = live ? queryOf(live) : undefined;
    // A publish entry without a hash proves nothing about the live query (a
    // check's "recorded" logged none until 2026-12-22), so it can't hide the one before it.
    const lastDecisive = [...mine]
      .reverse()
      .find((e) => e.action === 'rollback' || ((e.action === 'published' || e.action === 'recorded') && e.queryHash !== undefined));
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

// ─── the batch list ───────────────────────────────────────────────────────

export type BatchProgress = 'problem' | 'waiting-for-approval' | 'not-started' | 'in-progress' | 'released';

export interface BatchSummary {
  ref: BatchRef;
  alerts: number;
  /** Approved by the sync, and not yet published or rolled back. */
  approved: number;
  published: number;
  rolledBack: number;
  /** Neither approved nor published. */
  waiting: number;
  syncedAt?: string;
  progress: BatchProgress;
  lastActivity?: { action: ReleaseAction; by: string; at: string; title: string };
  owner?: BatchOwner;
  /** Why the batch notebook could not be read. */
  error?: string;
}

/**
 * Notebooks read at once for the batch list. A batch notebook carries the
 * stored results of its query runs (up to 4.7 MB of JSON on Lower, 98 MB for
 * all 44), so each read is reduced to its approvals straight away and only a
 * few are in memory together: a function has 256 MB.
 */
const NOTEBOOK_READ_CONCURRENCY = 5;
const BATCH_RE = /^batch-\d+$/;

/** What the batch list needs from one notebook: a few kilobytes, not its stored results. */
interface NotebookApprovals {
  ids: string[];
  syncedAt?: string;
  approved: Set<string>;
}

async function notebookApprovals(sections: Section[]): Promise<NotebookApprovals> {
  const ids = reviewIdsOf(sections);
  const header = sections.find((x) => typeof x.id === 'string' && x.id.startsWith('hdr-'))?.markdown ?? '';
  const cards = await cardsOf(sections, ids);
  const out: NotebookApprovals = { ids, approved: new Set(ids.filter((id) => cards.get(id)?.approval.state === 'approved')) };
  const syncedAt = headerSyncedAt(header);
  if (syncedAt) out.syncedAt = syncedAt;
  return out;
}

function progressOf(s: BatchSummary, active: boolean): BatchProgress {
  const started = s.published + s.rolledBack > 0 || active;
  if (s.approved > 0) return started ? 'in-progress' : 'not-started';
  return s.published > 0 ? 'released' : 'waiting-for-approval';
}

/**
 * Every batch's progress for the batch list: one read of each notebook (the
 * approvals) and one release-log query for all of them. Published here means
 * the release log's latest publish of the alert. The batch page also reads each
 * alert live (owner changes, an alert published outside the app), so its
 * states can differ from these counts.
 */
export async function batchSummaries(ctx: ReleaseCtx): Promise<BatchSummary[]> {
  const refs = await listBatches(ctx);
  if (!refs.length) return [];
  const times = refs.map((r) => Date.parse(r.createdTime)).filter((t) => !Number.isNaN(t));
  const since = new Date(times.length ? Math.min(...times) : ctx.now().getTime() - 90 * 86_400_000).toISOString();
  const now = ctx.now().getTime();

  // The release-log query and the notebook reads run together; each batch then joins both.
  const [records, notebooks] = await Promise.all([
    ctx.dql(releaseLogQuery({ sinceIso: since })).then((r) => r.records),
    mapLimit(refs, NOTEBOOK_READ_CONCURRENCY, async (ref): Promise<NotebookApprovals | { error: string } | undefined> => {
      if (ref.problem) return undefined;
      try {
        // Reduced here, so the notebook's stored results are garbage before the next read.
        return await notebookApprovals(contentSections((await ctx.documents.getDocumentFull(ref.notebookId, true)).content));
      } catch (e) {
        return { error: `the batch notebook could not be read: ${errText(e)}` };
      }
    }),
  ]);
  const log = parseReleaseRecords(records);
  const owners = latestOwners(records);

  return refs.map((ref, i) => {
    const entries = log.filter((e) => e.batch === ref.batch).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const s: BatchSummary = { ref, alerts: 0, approved: 0, published: 0, rolledBack: 0, waiting: 0, progress: 'problem' };
    const last = entries[entries.length - 1];
    if (last) s.lastActivity = { action: last.action, by: last.operatorName, at: last.at, title: last.title };
    const owner = owners.get(ref.batch);
    if (owner) s.owner = owner;
    const notebook = notebooks[i];
    if (!notebook) return s;
    if ('error' in notebook) {
      s.error = notebook.error;
      return s;
    }
    if (notebook.syncedAt) s.syncedAt = notebook.syncedAt;
    for (const id of notebook.ids) {
      const decisive = [...entries].reverse().find((e) => e.objectId === id && (e.action === 'published' || e.action === 'recorded' || e.action === 'rollback'));
      if (decisive?.action === 'rollback') s.rolledBack++;
      else if (decisive) s.published++;
      else if (notebook.approved.has(id)) s.approved++;
      else s.waiting++;
    }
    s.alerts = notebook.ids.length;
    const active = entries.some((e) => (e.action === 'checked' || e.action === 'published') && now - Date.parse(e.at) <= IN_PROGRESS_MS);
    s.progress = progressOf(s, active);
    return s;
  });
}

/** Record who looks after a batch (free text; empty clears it). Writes one release-log event, nothing else. */
export async function setBatchOwner(batch: string, owner: string, ctx: ReleaseCtx): Promise<{ owner?: BatchOwner }> {
  if (typeof batch !== 'string' || !BATCH_RE.test(batch)) throw new Error(`"${String(batch)}" is not a batch name`);
  const text = ownerText(owner);
  if (text === undefined) throw new Error('the owner must be text');
  const at = ctx.now().toISOString();
  await ctx.ingest([
    toOwnerBizEvent({ at, tenant: ctx.tenant, batch, owner: text, operatorId: ctx.operator.id, operatorName: ctx.operator.name, appVersion: ctx.appVersion }),
  ]);
  return text ? { owner: { owner: text, by: ctx.operator.name, at } } : {};
}

// ─── check and publish one alert ──────────────────────────────────────────

export interface PublishPlan {
  objectId: string;
  batch: string;
  title: string;
  /** The whole live value the plan was built from: a publish writes nothing if the alert differs from it. */
  liveValue: Record<string, unknown>;
  value: Record<string, unknown>;
  schemaVersion?: string;
  finalQuery: string;
}

export type CheckResult =
  | { result: 'ready'; signed: SignedPlan<PublishPlan>; reasons: string[]; series?: number; entityColumn?: string; diff: GateOutcome['diff'] }
  | { result: 'recorded' | 'skipped'; gate: string; reasons: string[]; stop?: true };

export type PublishResult = { result: 'published' | 'recorded'; warning?: string } | { result: 'skipped' | 'failed'; reason: string; stop?: true };

const DEFAULT_DEADLINE_MS = 100_000;

/** Write one release-log entry; a failed write never fails the action, it comes back as a warning. */
async function logEntry(
  ctx: ReleaseCtx,
  action: ReleaseAction,
  e: { batch: string; objectId: string; title: string; reason?: string; queryHash?: string },
): Promise<string | undefined> {
  const entry: ReleaseEntry = {
    action,
    at: ctx.now().toISOString(),
    tenant: ctx.tenant,
    batch: e.batch,
    objectId: e.objectId,
    title: e.title,
    operatorId: ctx.operator.id,
    operatorName: ctx.operator.name,
    appVersion: ctx.appVersion,
  };
  if (e.reason !== undefined) entry.reason = e.reason;
  if (e.queryHash !== undefined) entry.queryHash = e.queryHash;
  try {
    await ctx.ingest([toBizEvent(entry)]);
    return undefined;
  } catch (err) {
    return `the release log write failed: ${errText(err)}`;
  }
}

const authStop = (e: unknown): string => `the app's token was refused (${errText(e)}); stop and tell the migration team`;

/**
 * Run every publish check for one alert and, when it passes, sign the value a
 * publish would write. Never writes the alert (the server validation is a
 * validateOnly PUT). Bounded by `deadlineMs`: past it, it answers "took too
 * long" and writes nothing more.
 */
export async function checkAlert(batch: string, objectId: string, ctx: ReleaseCtx): Promise<CheckResult> {
  const state = { cancelled: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CheckResult>((resolve) => {
    timer = setTimeout(() => {
      state.cancelled = true;
      resolve({
        result: 'skipped',
        gate: 'took too long',
        reasons: ['the check took longer than the app allows; try again, or ask the migration team'],
      });
    }, ctx.deadlineMs ?? DEFAULT_DEADLINE_MS);
  });
  try {
    return await Promise.race([checkInner(batch, objectId, ctx, state), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkInner(batch: string, objectId: string, ctx: ReleaseCtx, state: { cancelled: boolean }): Promise<CheckResult> {
  let title = objectId;
  const finish = async (action: 'checked' | 'recorded' | 'skipped', out: CheckResult, hash?: string): Promise<CheckResult> => {
    if (state.cancelled) return out;
    await logEntry(ctx, action, { batch, objectId, title, reason: action === 'skipped' ? out.reasons[0] : undefined, queryHash: hash });
    return out;
  };
  const skip = (gate: string, reason: string) => finish('skipped', { result: 'skipped', gate, reasons: [reason] });

  try {
    const ref = await batchRef(batch, ctx);
    if (ref.problem) return { result: 'skipped', gate: 'batch problem', reasons: [ref.problem] };
    const sections = contentSections((await ctx.documents.getDocumentFull(ref.notebookId, true)).content);
    if (!sections.some((s) => s.id === `review-${objectId}`)) return { result: 'skipped', gate: 'not in this batch', reasons: [`${objectId} has no card in ${batch}`] };
    const card = (await cardsOf(sections, [objectId])).get(objectId)!;
    title = card.title ?? objectId;
    if (card.approval.state !== 'approved') return skip('not approved', approvalReason(card.approval));

    let live;
    try {
      live = await ctx.settings.getObject(objectId);
    } catch (e) {
      if (e instanceof SettingsApiError && e.status === 404) return skip('the alert no longer exists', 'the alert no longer exists');
      throw e;
    }
    const value = live.value ?? {};
    if (typeof value.title === 'string' && value.title.trim()) title = value.title;
    const liveQuery = detectorQuery(value);
    if (liveQuery === undefined) return skip('the alert has no query input', 'the live alert has no query input, so there is nowhere to put the approved query');
    const approved = card.approved ?? '';
    if (isEffectivelyEmpty(approved)) return skip('empty query', 'empty query: the approved tile holds nothing but comments and whitespace');

    const alreadyRunsApproved = liveQuery.trim() === approved.trim();
    if (!alreadyRunsApproved) {
      const since = driftSince(ref.createdTime, card.approval);
      const events = parseAuditRecords((await ctx.dql(auditEventsQuery([objectId], since))).records);
      const drift = ownerDrift(events, since, ctx.appUserId);
      if (drift.drift) return skip('changed by owner', ownerChangeReason(drift.at, drift.by));
    }

    const updateToken = typeof live.updateToken === 'string' ? live.updateToken : undefined;
    const schemaVersion = typeof live.schemaVersion === 'string' ? live.schemaVersion : undefined;
    const gates = await runPublishGates(
      {
        objectId,
        live: { value, updateToken, schemaVersion },
        liveQuery,
        approved,
        override: card.approval.state === 'approved' ? card.approval.override : undefined,
        alreadyRunsApproved,
        notes: [],
      },
      {
        run: (q, w) => ctx.dql(q, w),
        validate: (id, body) => ctx.settings.putObject(id, body, { validateOnly: true }),
        ...(ctx.fallbackActor ? { fallbackActor: ctx.fallbackActor } : {}),
      },
    );
    if (gates.result === 'skipped') return finish('skipped', { result: 'skipped', gate: gates.gate, reasons: gates.reasons });
    // Recorded means the live alert already carries the published value, so its
    // query's hash is what the batch page compares a logged publish against.
    if (gates.result === 'recorded') return finish('recorded', { result: 'recorded', gate: gates.gate, reasons: gates.reasons }, await queryHash(liveQuery));

    const plan: PublishPlan = { objectId, batch, title, liveValue: value, value: gates.value!, finalQuery: gates.finalQuery ?? approved };
    if (schemaVersion) plan.schemaVersion = schemaVersion;
    const signed = await signPlan(plan, ctx.signingSecret, ctx.now());
    const out: CheckResult = { result: 'ready', signed, reasons: gates.reasons, diff: gates.diff };
    if (gates.series !== undefined) out.series = gates.series;
    if (gates.entityColumn) out.entityColumn = gates.entityColumn;
    return finish('checked', out);
  } catch (e) {
    if (isAuthFailure(e)) return { result: 'skipped', gate: 'not allowed', reasons: [authStop(e)], stop: true };
    return skip('the check failed', `the check failed: ${errText(e)}`);
  }
}

/**
 * Write one checked alert. Only a value `checkAlert` signed in the last 30
 * minutes is written, only onto the exact live value it was checked against,
 * with that re-read's updateToken. A 5xx or lost answer is settled by one
 * re-read, never re-sent; a 401/403 stops the batch.
 */
export async function publishAlert(signed: unknown, ctx: ReleaseCtx): Promise<PublishResult> {
  const v = await verifyPlan<PublishPlan>(signed, ctx.signingSecret, ctx.now());
  if (!v.ok) {
    const reason =
      v.reason === 'expired'
        ? 'the check is more than 30 minutes old; check it again'
        : 'the check was altered or is unreadable; check it again';
    return { result: 'skipped', reason };
  }
  const plan = v.plan;
  const ids = { batch: plan.batch, objectId: plan.objectId, title: plan.title };
  const done = async (result: 'published' | 'recorded', warning?: string): Promise<PublishResult> => {
    const logWarning = await logEntry(ctx, result, { ...ids, queryHash: await queryHash(detectorQuery(plan.value) ?? plan.finalQuery) });
    const warnings = [warning, logWarning && `${result}, but ${logWarning}`].filter(Boolean);
    return warnings.length ? { result, warning: warnings.join('; ') } : { result };
  };
  const fail = async (reason: string, stop?: true): Promise<PublishResult> => {
    if (!stop) await logEntry(ctx, 'failed', { ...ids, reason });
    return stop ? { result: 'failed', reason, stop } : { result: 'failed', reason };
  };
  const skip = async (reason: string): Promise<PublishResult> => {
    await logEntry(ctx, 'skipped', { ...ids, reason });
    return { result: 'skipped', reason };
  };

  let live;
  try {
    live = await ctx.settings.getObject(plan.objectId);
  } catch (e) {
    if (isAuthFailure(e)) return fail(authStop(e), true);
    if (e instanceof SettingsApiError && e.status === 404) return skip('the alert no longer exists');
    return fail(`the alert could not be read: ${errText(e)}`);
  }
  const liveValue = live.value ?? {};
  if (!detectorValuesEqual(liveValue, plan.liveValue)) {
    if (hasPublishedValue(liveValue, plan.value)) return done('recorded');
    return skip('the alert changed since the check; check it again');
  }

  try {
    await ctx.settings.putObject(plan.objectId, {
      value: plan.value,
      updateToken: typeof live.updateToken === 'string' ? live.updateToken : undefined,
      schemaVersion: plan.schemaVersion,
    });
  } catch (e) {
    if (isAuthFailure(e)) return fail(authStop(e), true);
    if (e instanceof SettingsApiError && (e.status === 409 || e.status === 412)) return skip('the alert changed since the check; check it again');
    let reread: Record<string, unknown> | undefined;
    try {
      reread = (await ctx.settings.getObject(plan.objectId)).value ?? {};
    } catch {
      reread = undefined;
    }
    if (reread && hasPublishedValue(reread, plan.value)) return done('published', "the write's answer was lost; confirmed by re-reading");
    return fail(`the write failed (${errText(e)}); not retried — re-read the alert before trying again`);
  }

  let stored: Record<string, unknown>;
  try {
    stored = (await ctx.settings.getObject(plan.objectId)).value ?? {};
  } catch (e) {
    return done('published', `written, but the re-read to confirm it failed (${errText(e)})`);
  }
  if (!hasPublishedValue(stored, plan.value)) {
    const parts = [...publishedPartsDiff(stored, plan.value), ...(queryOffsetOf(stored) !== queryOffsetOf(plan.value) ? ['query offset'] : [])];
    return fail(`the stored value differs from what was written (${parts.join(', ')}); check the alert`);
  }
  return done('published');
}

// ─── roll back one alert, and its health ──────────────────────────────────

export type RollbackResult = { result: 'rolled-back'; warning?: string } | { result: 'refused' | 'failed'; reason: string; stop?: true };

/**
 * Put back the query and event fields the app's own latest publish replaced,
 * onto the CURRENT live value, so later owner edits outside them (threshold,
 * enabled) survive. Refused when the query or event fields changed since that
 * publish, or when the audit log shows no app publish (yet: it can lag a few
 * minutes). A CLI publish is rolled back with the CLI.
 */
export async function rollbackAlert(batch: string, objectId: string, ctx: ReleaseCtx): Promise<RollbackResult> {
  let title = objectId;
  const refuse = (reason: string): RollbackResult => ({ result: 'refused', reason });
  const fail = async (reason: string, stop?: true): Promise<RollbackResult> => {
    if (!stop) await logEntry(ctx, 'failed', { batch, objectId, title, reason: `rollback: ${reason}` });
    return stop ? { result: 'failed', reason, stop } : { result: 'failed', reason };
  };

  const ref = await batchRef(batch, ctx);
  if (ref.problem) return refuse(ref.problem);
  let live;
  try {
    live = await ctx.settings.getObject(objectId);
  } catch (e) {
    if (isAuthFailure(e)) return fail(authStop(e), true);
    if (e instanceof SettingsApiError && e.status === 404) return refuse('the alert no longer exists');
    return fail(`the alert could not be read: ${errText(e)}`);
  }
  const liveValue = live.value ?? {};
  if (typeof liveValue.title === 'string' && liveValue.title.trim()) title = liveValue.title;

  let events: AuditEvent[];
  try {
    events = parseAuditRecords((await ctx.dql(auditEventsQuery([objectId], ref.createdTime))).records);
  } catch (e) {
    if (isAuthFailure(e)) return fail(authStop(e), true);
    return fail(`the audit log could not be read: ${errText(e)}`);
  }
  const source = rollbackSource(events, ctx.appUserId, liveValue);
  if (!source.ok) {
    if (source.reason === 'no-app-publish') {
      return refuse('no publish by this app found; the audit log can take a few minutes, so try again shortly. A CLI publish is rolled back with the CLI.');
    }
    return refuse(`edited by ${source.by ?? 'someone'} on ${(source.at ?? '').slice(0, 10)} since it was published; ask the migration team`);
  }

  const value = restoreValue(liveValue, source.before);
  try {
    await ctx.settings.putObject(objectId, {
      value,
      updateToken: typeof live.updateToken === 'string' ? live.updateToken : undefined,
      schemaVersion: typeof live.schemaVersion === 'string' ? live.schemaVersion : undefined,
    });
  } catch (e) {
    if (isAuthFailure(e)) return fail(authStop(e), true);
    if (e instanceof SettingsApiError && (e.status === 409 || e.status === 412)) return refuse('the alert changed while rolling back; try again');
    let reread: Record<string, unknown> | undefined;
    try {
      reread = (await ctx.settings.getObject(objectId)).value ?? {};
    } catch {
      reread = undefined;
    }
    if (!(reread && hasPublishedValue(reread, value))) {
      return fail(`the write failed (${errText(e)}); not retried — re-read the alert before trying again`);
    }
  }

  const stored = (await ctx.settings.getObject(objectId)).value ?? {};
  if (!hasPublishedValue(stored, value)) {
    const parts = [...publishedPartsDiff(stored, value), ...(queryOffsetOf(stored) !== queryOffsetOf(value) ? ['query offset'] : [])];
    return fail(`the stored value differs from the pre-publish one (${parts.join(', ')}); check the alert`);
  }
  const logWarning = await logEntry(ctx, 'rollback', { batch, objectId, title });
  return logWarning ? { result: 'rolled-back', warning: `rolled back, but ${logWarning}` } : { result: 'rolled-back' };
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Events since the app published the alert against the same length of time
 * before, its affected entities, and the run problems that kept coming back in
 * the last 24 hours (or since publishing), with the flags.
 */
export async function alertHealth(batch: string, objectId: string, ctx: ReleaseCtx): Promise<AlertHealth & { flags: HealthFlag[] }> {
  const ref = await batchRef(batch, ctx);
  if (ref.problem) throw new Error(ref.problem);
  const events = parseAuditRecords((await ctx.dql(auditEventsQuery([objectId], ref.createdTime))).records);
  const ours = events.filter((e) => e.userId === ctx.appUserId && e.type === 'UPDATE' && queryOf(e.before) !== queryOf(e.after));
  const publishedAt = ours[ours.length - 1]?.timestamp;
  if (!publishedAt) throw new Error('no publish by this app found in the audit log (it can take a few minutes)');

  const now = ctx.now();
  const pubMs = Date.parse(publishedAt);
  const span = Math.max(0, now.getTime() - pubMs);
  const iso = (ms: number) => new Date(ms).toISOString();
  const since = (await ctx.dql(eventsQuery([objectId], iso(pubMs), iso(now.getTime())))).records;
  const before = (await ctx.dql(eventsQuery([objectId], iso(pubMs - span), iso(pubMs)))).records;
  const statusFrom = Math.max(pubMs, now.getTime() - STATUS_WINDOW_HOURS * 36e5);
  const status = (await ctx.dql(statusQuery([objectId], iso(statusFrom)))).records;

  const h: AlertHealth = {
    objectId,
    publishedAt: iso(pubMs),
    hoursSince: Math.round((span / 36e5) * 10) / 10,
    eventsSince: since.reduce((s, r) => s + num(r['events']), 0),
    eventsBefore: before.reduce((s, r) => s + num(r['events']), 0),
    entitiesSince: since.filter((r) => r['entity'] !== null && r['entity'] !== undefined && r['entity'] !== '').length,
    longestOpenMinutes: since.reduce((m, r) => Math.max(m, num(r['longestMinutes'])), 0),
    maxEventsOneEntity: since.reduce((m, r) => Math.max(m, num(r['events'])), 0),
    ...runStatus(status),
    statusWindowHours: Math.round(((now.getTime() - statusFrom) / 36e5) * 10) / 10,
  };
  return { ...h, flags: healthFlags(h, ctx.thresholds) };
}
