/**
 * health-flags — what the release app's Health page flags for an alert after
 * it was published: noisy (far more Davis events than the same period before
 * publishing), storm (many entities), errors (the detector's own run status).
 * Thresholds come from the app's connection setting, these are the defaults.
 *
 * No Node imports: the release app bundles this.
 */

export interface NoiseThresholds {
  /** Noisy when events since publishing exceed this many times the events before. */
  ratio: number;
  /** The ratio rule only applies from this many events. */
  minEvents: number;
  /** With no events before publishing: noisy above this many events a day. */
  perDayNoBaseline: number;
  /** Storm when more entities than this raised events. */
  entities: number;
}

export const DEFAULT_THRESHOLDS: NoiseThresholds = { ratio: 3, minEvents: 5, perDayNoBaseline: 10, entities: 25 };

export interface AlertHealth {
  objectId: string;
  publishedAt: string;
  hoursSince: number;
  eventsSince: number;
  /** Events over the same length of time just before publishing. */
  eventsBefore: number;
  entitiesSince: number;
  longestOpenMinutes: number;
  maxEventsOneEntity: number;
  statusProblems: Array<{ status: string; message: string; count: number }>;
}

export type HealthFlag = 'noisy' | 'storm' | 'errors';

export function healthFlags(h: AlertHealth, t: NoiseThresholds): HealthFlag[] {
  const out: HealthFlag[] = [];
  const byRatio = h.eventsBefore > 0 && h.eventsSince >= t.minEvents && h.eventsSince > t.ratio * h.eventsBefore;
  const perDay = h.eventsSince / Math.max(1, h.hoursSince / 24);
  const noBaseline = h.eventsBefore === 0 && perDay > t.perDayNoBaseline;
  if (byRatio || noBaseline) out.push('noisy');
  if (h.entitiesSince > t.entities) out.push('storm');
  if (h.statusProblems.some((p) => p.status === 'ERROR' || p.status === 'WARNING')) out.push('errors');
  return out;
}

const OBJECT_ID_RE = /^[A-Za-z0-9_-]+$/;

function idList(objectIds: string[]): string {
  if (!objectIds.length || objectIds.some((id) => !OBJECT_ID_RE.test(id))) throw new Error('health query: every object id must match [A-Za-z0-9_-]+');
  return objectIds.map((id) => `"${id}"`).join(', ');
}

function iso(v: string): string {
  if (Number.isNaN(Date.parse(v))) throw new Error(`health query: "${v}" is not a date`);
  return new Date(v).toISOString();
}

/**
 * Davis events the detectors raised in a window, one row per detector and
 * entity: distinct events, and the longest any stayed open (minutes). The caller
 * rolls the rows up per detector.
 */
export function eventsQuery(objectIds: string[], fromIso: string, toIso: string): string {
  return [
    `fetch dt.davis.events, from:"${iso(fromIso)}", to:"${iso(toIso)}"`,
    '| filter event.kind == "DAVIS_EVENT" and dt.settings.schema_id == "builtin:davis.anomaly-detectors"',
    `| filter in(dt.settings.object_id, array(${idList(objectIds)}))`,
    '| fieldsAdd entity = coalesce(dt.smartscape_source.id, dt.source_entity), openMinutes = toLong(coalesce(event.end, now()) - event.start) / 60000000000',
    '| summarize events = countDistinct(event.id), longestMinutes = max(openMinutes), by:{dt.settings.object_id, entity}',
  ].join('\n');
}

/** The detectors' run-status events since publishing (the runbook's soak query). */
export function statusQuery(objectIds: string[], sinceIso: string): string {
  return [
    `fetch dt.system.events, from:"${iso(sinceIso)}"`,
    '| filter event.kind == "ANOMALY_DETECTOR_STATUS_EVENT"',
    `| filter in(dt.settings.object_id, array(${idList(objectIds)}))`,
    '| summarize n = count(), by:{dt.settings.object_id, davis.anomaly_detector.status, davis.anomaly_detector.message}',
  ].join('\n');
}
