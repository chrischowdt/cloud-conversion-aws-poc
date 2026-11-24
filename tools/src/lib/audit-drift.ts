/**
 * audit-drift — the release app's drift check and rollback source, from the
 * tenant's audit log instead of files on one laptop.
 *
 * Every create/update/delete of an anomaly detector is an AUDIT_EVENT in
 * dt.system.events (provider SETTINGS) with the full value before and after.
 * Measured on Lower 2026-11-24: rebuilding each staged alert's query as of its
 * batch notebook's creation from these events matched the local baseline for
 * 1,051 of 1,052 alerts; the one miss was a case the local baseline got wrong.
 *
 *   ownerDrift      an UPDATE after `since`, by anyone but the app's service
 *                   user, that changed the query input. Threshold, enabled and
 *                   event-template edits don't count: the publish carries them
 *                   over from live.
 *   rollbackSource  the app's own latest query-changing UPDATE, refused when the
 *                   query or event fields were edited since.
 *
 * No Node imports: the release app bundles this.
 */

import { detectorQuery } from './detector-value.ts';
import { publishedPartsEqual } from './detector-publish.ts';

export interface AuditEvent {
  timestamp: string;
  type: 'CREATE' | 'UPDATE' | 'DELETE' | string;
  userId?: string;
  objectId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

const OBJECT_ID_RE = /^[A-Za-z0-9_-]+$/;

/** Every audit event for these detectors since `sinceIso`, oldest first. */
export function auditEventsQuery(objectIds: string[], sinceIso: string): string {
  if (!objectIds.length || objectIds.some((id) => !OBJECT_ID_RE.test(id))) {
    throw new Error(`auditEventsQuery: every object id must match ${OBJECT_ID_RE} (got ${JSON.stringify(objectIds).slice(0, 120)})`);
  }
  if (Number.isNaN(Date.parse(sinceIso))) throw new Error(`auditEventsQuery: "${sinceIso}" is not a date`);
  const ids = objectIds.map((id) => `"${id}"`).join(', ');
  return [
    `fetch dt.system.events, from:"${new Date(sinceIso).toISOString()}"`,
    '| filter event.kind == "AUDIT_EVENT" and event.provider == "SETTINGS"',
    '| filter details.dt.settings.schema_id == "builtin:davis.anomaly-detectors"',
    `| filter in(details.dt.settings.object_id, array(${ids}))`,
    '| fields timestamp, event.type, user.id, oid = details.dt.settings.object_id, before = details.json_before, after = details.json_after',
    '| sort timestamp asc',
  ].join('\n');
}

function parseJson(v: unknown): Record<string, unknown> | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  try {
    const parsed = JSON.parse(v) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The records `auditEventsQuery` returns, as events. */
export function parseAuditRecords(records: Array<Record<string, unknown>>): AuditEvent[] {
  return records.map((r) => ({
    timestamp: String(r['timestamp'] ?? ''),
    type: String(r['event.type'] ?? ''),
    userId: typeof r['user.id'] === 'string' ? r['user.id'] : undefined,
    objectId: String(r['oid'] ?? ''),
    before: parseJson(r['before']),
    after: parseJson(r['after']),
  }));
}

const queryOf = (v: Record<string, unknown> | undefined): string | undefined => (v ? detectorQuery(v)?.trim() : undefined);
const changesQuery = (e: AuditEvent): boolean => e.type === 'UPDATE' && queryOf(e.before) !== queryOf(e.after);
const after = (e: AuditEvent, iso: string): boolean => Date.parse(e.timestamp) > Date.parse(iso);

export type DriftVerdict = { drift: false } | { drift: true; at: string; by?: string };

/** An owner's query change after `sinceIso` (see the module comment). Reports the latest one. */
export function ownerDrift(events: AuditEvent[], sinceIso: string, appUserId: string): DriftVerdict {
  const owners = events.filter((e) => after(e, sinceIso) && e.userId !== appUserId && changesQuery(e));
  const last = owners[owners.length - 1];
  return last ? { drift: true, at: last.timestamp, by: last.userId } : { drift: false };
}

export type RollbackSource =
  | { ok: true; before: Record<string, unknown>; after: Record<string, unknown>; at: string }
  | { ok: false; reason: 'no-app-publish' | 'edited-since'; at?: string; by?: string };

/** The app's latest publish to undo, or why there is none to undo safely. */
export function rollbackSource(events: AuditEvent[], appUserId: string, liveValue: Record<string, unknown>): RollbackSource {
  const ours = events.filter((e) => e.userId === appUserId && changesQuery(e) && e.before && e.after);
  const publish = ours[ours.length - 1];
  if (!publish) return { ok: false, reason: 'no-app-publish' };
  if (!publishedPartsEqual(liveValue, publish.after!)) {
    const later = events.filter((e) => after(e, publish.timestamp));
    const last = later[later.length - 1];
    return { ok: false, reason: 'edited-since', at: last?.timestamp, by: last?.userId };
  }
  return { ok: true, before: publish.before!, after: publish.after!, at: publish.timestamp };
}
