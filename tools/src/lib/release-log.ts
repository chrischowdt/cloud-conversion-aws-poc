/**
 * release-log — the release app's record of what operators did, as business
 * events (event.provider `cct.alert-release`). The app reads it back for batch
 * states and the "someone is releasing" banner; reconcile-alert-releases reads
 * it to update the `alerts` sheet. Who clicked lives only here: Settings history
 * and the audit log show the service user.
 *
 * No Node imports: the release app bundles this.
 */

export const RELEASE_PROVIDER = 'cct.alert-release';

export type ReleaseAction = 'checked' | 'published' | 'recorded' | 'skipped' | 'rollback' | 'failed';
const ACTIONS: readonly ReleaseAction[] = ['checked', 'published', 'recorded', 'skipped', 'rollback', 'failed'];

export interface ReleaseEntry {
  action: ReleaseAction;
  at: string;
  tenant: string;
  batch: string;
  objectId: string;
  title: string;
  operatorId: string;
  operatorName: string;
  reason?: string;
  queryHash?: string;
  appVersion: string;
}

export function toBizEvent(e: ReleaseEntry): Record<string, unknown> {
  const ev: Record<string, unknown> = {
    'event.provider': RELEASE_PROVIDER,
    'event.type': e.action,
    timestamp: e.at,
    'cct.tenant': e.tenant,
    'cct.batch': e.batch,
    'cct.object_id': e.objectId,
    'cct.title': e.title,
    'cct.operator.id': e.operatorId,
    'cct.operator.name': e.operatorName,
    'cct.app_version': e.appVersion,
  };
  if (e.reason !== undefined) ev['cct.reason'] = e.reason;
  if (e.queryHash !== undefined) ev['cct.query_hash'] = e.queryHash;
  return ev;
}

const OBJECT_ID_RE = /^[A-Za-z0-9_-]+$/;
const BATCH_RE = /^batch-\d+$/;

export function releaseLogQuery(opts: { sinceIso: string; batch?: string; objectIds?: string[] }): string {
  if (Number.isNaN(Date.parse(opts.sinceIso))) throw new Error(`releaseLogQuery: "${opts.sinceIso}" is not a date`);
  if (opts.batch !== undefined && !BATCH_RE.test(opts.batch)) throw new Error(`releaseLogQuery: "${opts.batch}" is not a batch name`);
  if (opts.objectIds?.some((id) => !OBJECT_ID_RE.test(id))) throw new Error('releaseLogQuery: an object id has characters outside [A-Za-z0-9_-]');
  const lines = [
    `fetch bizevents, from:"${new Date(opts.sinceIso).toISOString()}"`,
    `| filter event.provider == "${RELEASE_PROVIDER}"`,
  ];
  if (opts.batch) lines.push(`| filter cct.batch == "${opts.batch}"`);
  if (opts.objectIds?.length) lines.push(`| filter in(cct.object_id, array(${opts.objectIds.map((id) => `"${id}"`).join(', ')}))`);
  lines.push('| sort timestamp asc');
  return lines.join('\n');
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The records `releaseLogQuery` returns. Records of another type (a probe) are dropped. */
export function parseReleaseRecords(records: Array<Record<string, unknown>>): ReleaseEntry[] {
  const out: ReleaseEntry[] = [];
  for (const r of records) {
    const action = str(r['event.type']) as ReleaseAction | undefined;
    if (!action || !ACTIONS.includes(action)) continue;
    const e: ReleaseEntry = {
      action,
      at: str(r['timestamp']) ?? '',
      tenant: str(r['cct.tenant']) ?? '',
      batch: str(r['cct.batch']) ?? '',
      objectId: str(r['cct.object_id']) ?? '',
      title: str(r['cct.title']) ?? '',
      operatorId: str(r['cct.operator.id']) ?? '',
      operatorName: str(r['cct.operator.name']) ?? '',
      appVersion: str(r['cct.app_version']) ?? '',
    };
    const reason = str(r['cct.reason']);
    const hash = str(r['cct.query_hash']);
    if (reason !== undefined) e.reason = reason;
    if (hash !== undefined) e.queryHash = hash;
    out.push(e);
  }
  return out;
}

// ─── batch owners ─────────────────────────────────────────────────────────
// Who is looking after a batch: free text an operator types on the batch list.
// A business event of its own type, so parseReleaseRecords and the sheet never
// see it; the latest one per batch wins, and an empty owner clears it.

export const OWNER_EVENT_TYPE = 'batch-owner';
const OWNER_MAX = 80;

export interface OwnerEntry {
  at: string;
  tenant: string;
  batch: string;
  /** Empty clears the owner. */
  owner: string;
  operatorId: string;
  operatorName: string;
  appVersion: string;
}

export interface BatchOwner {
  owner: string;
  by: string;
  at: string;
}

export function toOwnerBizEvent(e: OwnerEntry): Record<string, unknown> {
  return {
    'event.provider': RELEASE_PROVIDER,
    'event.type': OWNER_EVENT_TYPE,
    timestamp: e.at,
    'cct.tenant': e.tenant,
    'cct.batch': e.batch,
    'cct.owner': e.owner,
    'cct.operator.id': e.operatorId,
    'cct.operator.name': e.operatorName,
    'cct.app_version': e.appVersion,
  };
}

/** The latest owner per batch from release-log records; a batch whose latest owner is empty has none. */
export function latestOwners(records: Array<Record<string, unknown>>): Map<string, BatchOwner> {
  const latest = new Map<string, BatchOwner>();
  for (const r of records) {
    if (r['event.type'] !== OWNER_EVENT_TYPE) continue;
    const batch = str(r['cct.batch']);
    const at = str(r['timestamp']) ?? '';
    if (!batch || !BATCH_RE.test(batch)) continue;
    const seen = latest.get(batch);
    if (seen && Date.parse(seen.at) > Date.parse(at)) continue;
    latest.set(batch, { owner: str(r['cct.owner']) ?? '', by: str(r['cct.operator.name']) ?? '', at });
  }
  for (const [batch, o] of latest) if (!o.owner) latest.delete(batch);
  return latest;
}

/** An owner as typed, cleaned for the log: one line, no control characters, at most 80 characters. Not a string: undefined. */
export function ownerText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const printable = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return printable.replace(/\s+/g, ' ').trim().slice(0, OWNER_MAX);
}

export interface SheetUpdate {
  asset_id: string;
  status?: 'promoted' | 'rolled-back';
  decision?: 'Published' | 'Needs Review';
  promoted_at?: string;
  reasons?: string;
}

/**
 * One sheet update per alert: its latest publish/recorded (promoted, Published)
 * or rollback (rolled-back, Needs Review), plus the reason of a skip or failure
 * that came after it. `checked` entries say nothing for the sheet.
 */
export function sheetUpdatesFrom(entries: ReleaseEntry[]): SheetUpdate[] {
  const byAlert = new Map<string, ReleaseEntry[]>();
  for (const e of [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    (byAlert.get(e.objectId) ?? byAlert.set(e.objectId, []).get(e.objectId)!).push(e);
  }
  const out: SheetUpdate[] = [];
  for (const [id, list] of [...byAlert].sort(([a], [b]) => a.localeCompare(b))) {
    const decisive = [...list].reverse().find((e) => e.action === 'published' || e.action === 'recorded' || e.action === 'rollback');
    const row: SheetUpdate = { asset_id: id };
    if (decisive?.action === 'rollback') {
      row.status = 'rolled-back';
      row.decision = 'Needs Review';
    } else if (decisive) {
      row.status = 'promoted';
      row.decision = 'Published';
      row.promoted_at = decisive.at;
    }
    const last = list[list.length - 1]!;
    if ((last.action === 'skipped' || last.action === 'failed') && last.reason) row.reasons = `release: ${last.reason}`;
    if (row.status || row.reasons) out.push(row);
  }
  return out;
}
