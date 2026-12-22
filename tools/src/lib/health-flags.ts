/**
 * health-flags — what the release app's Health page flags for an alert after
 * it was published: noisy (far more Davis events than the same period before
 * publishing), storm (many entities), errors / warnings (the detector's own run
 * status, only when the problem keeps coming back). Noise thresholds come from
 * the app's connection setting, these are the defaults.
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

/**
 * A run problem counts only from this many failed (or warned) runs of one
 * status in the window. Dynatrace runs a detector every minute and reports only
 * its ERROR and WARNING runs, never the good ones, so this is the "keeps
 * failing" test: 10 of ~1,440 runs a day. Measured on Lower, 2026-12-11, 7
 * days: 793 of 925 alerts with errors had them in at most 3 hours, nearly all
 * tenant-wide (concurrent query limit, 10 s timeout, couldn't schedule); the
 * real failures (detector blocked, no 1-minute interval, model training not
 * finishing) came every minute or every hour. The first rule (3 separate
 * hours) still flagged 3 timeouts in a day; the user set 10 (2026-12-15).
 */
export const LASTING_FAILURES = 10;

/** The run status is read over the last 24 hours, or since publishing when that is shorter. */
export const STATUS_WINDOW_HOURS = 24;

export interface StatusProblem {
  status: string;
  message: string;
  count: number;
}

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
  /** Lasting run problems only (see LASTING_FAILURES), ERROR first, then most frequent. */
  statusProblems: StatusProblem[];
  /** Hours the run status was read over. */
  statusWindowHours: number;
  /** Failed or warned runs left out as one-offs. */
  oneOffProblems: number;
}

export type HealthFlag = 'noisy' | 'storm' | 'errors' | 'warnings';

export function healthFlags(h: AlertHealth, t: NoiseThresholds): HealthFlag[] {
  const out: HealthFlag[] = [];
  const byRatio = h.eventsBefore > 0 && h.eventsSince >= t.minEvents && h.eventsSince > t.ratio * h.eventsBefore;
  const perDay = h.eventsSince / Math.max(1, h.hoursSince / 24);
  const noBaseline = h.eventsBefore === 0 && perDay > t.perDayNoBaseline;
  if (byRatio || noBaseline) out.push('noisy');
  if (h.entitiesSince > t.entities) out.push('storm');
  if (h.statusProblems.some((p) => p.status === 'ERROR')) out.push('errors');
  if (h.statusProblems.some((p) => p.status === 'WARNING')) out.push('warnings');
  return out;
}

const RUN_STATUSES = ['ERROR', 'WARNING'] as const;

/**
 * statusQuery's rows (one per status and message) to the lasting problems and a
 * count of the one-offs. ERROR and WARNING are judged apart: a status is
 * lasting from LASTING_FAILURES runs, whatever the messages.
 */
export function runStatus(rows: Array<Record<string, unknown>>): Pick<AlertHealth, 'statusProblems' | 'oneOffProblems'> {
  const statusProblems: StatusProblem[] = [];
  let oneOffProblems = 0;
  for (const status of RUN_STATUSES) {
    const mine = rows.filter((r) => String(r['davis.anomaly_detector.status'] ?? '').toUpperCase() === status);
    const count = (rs: typeof mine) => rs.reduce((s, r) => s + num(r['n']), 0);
    if (count(mine) < LASTING_FAILURES) {
      oneOffProblems += count(mine);
      continue;
    }
    const byMessage = new Map<string, typeof mine>();
    for (const r of mine) {
      const message = String(r['davis.anomaly_detector.message'] ?? '').trim() || '(no message)';
      byMessage.set(message, [...(byMessage.get(message) ?? []), r]);
    }
    const problems = [...byMessage].map(([message, rs]) => ({ status, message, count: count(rs) }));
    statusProblems.push(...problems.sort((a, b) => b.count - a.count));
  }
  return { statusProblems, oneOffProblems };
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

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

/** The detectors' run-status events since `sinceIso` (the runbook's soak query). */
export function statusQuery(objectIds: string[], sinceIso: string): string {
  return [
    `fetch dt.system.events, from:"${iso(sinceIso)}"`,
    '| filter event.kind == "ANOMALY_DETECTOR_STATUS_EVENT"',
    `| filter in(dt.settings.object_id, array(${idList(objectIds)}))`,
    '| summarize n = count(), by:{dt.settings.object_id, davis.anomaly_detector.status, davis.anomaly_detector.message}',
  ].join('\n');
}
