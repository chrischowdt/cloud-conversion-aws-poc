/**
 * detector-gates — the publish checks that run once an alert's approved query
 * is known and its drift is settled: blocking lint, the 2-hour run, the entity
 * binding, the Davis series cap, the columns, the event fields, and the
 * server's own validation of the value.
 *
 * Moved out of commands/migrate-promote-detectors.ts (planOne) unchanged, so
 * the CLI and the release app (apps/alert-release) run one implementation. No
 * Node imports: the app bundles this into AppEngine functions.
 */

import { lintQuery } from './output-lint.ts';
import { DAVIS_SERIES_CAP, SOURCE_ID_DIM, emittedEntityColumn, resolveBinding, type BindingOutcome } from './detector-binding.ts';
import {
  buildPublishValue,
  decideEntity,
  hasPublishedValue,
  isAuthFailure,
  mapEventFields,
  publishedPartsEqual,
  queryOffsetOf,
  staticColumns,
  withColumnAliases,
  withNodeNameColumn,
  type EventProp,
} from './detector-publish.ts';
import { PUBLISH_OVERRIDES, type PublishOverride } from './decision-states.ts';
import type { EventTemplateChange } from './detector-value.ts';
import { DqlError, type DqlResult } from '../dynatrace/dql.ts';
import { SettingsApiError } from '../dynatrace/settings.ts';
import { DocumentApiError } from '../dynatrace/document.ts';

export const SEVEN_DAYS_MS = 7 * 864e5;
export const TWO_HOURS_MS = 2 * 36e5;
export const CAP_TEXT = DAVIS_SERIES_CAP.toLocaleString('en-US');

export interface GateInput {
  objectId: string;
  live: { value: Record<string, unknown>; updateToken?: string; schemaVersion?: string };
  liveQuery: string;
  /** The reviewer's query, already checked to be non-empty. */
  approved: string;
  override?: PublishOverride;
  /** The live alert already runs `approved`: what is left to write is decided by comparing the value with live. */
  alreadyRunsApproved: boolean;
  /** Carried in front of the notes the gates add. */
  notes: string[];
}

export interface GateCtx {
  run: (query: string, windowMs: number) => Promise<DqlResult>;
  /** The server's validation of a value, persisting nothing (a validateOnly PUT). */
  validate: (objectId: string, body: { value: Record<string, unknown>; updateToken?: string; schemaVersion?: string }) => Promise<void>;
  /**
   * The service user an alert is switched to when the server refuses the
   * user it runs as. A service user may save an alert only when the alert
   * runs as a service user, so one that runs as a person is refused.
   * Unset: such an alert is skipped.
   */
  fallbackActor?: string;
}

export interface GateOutcome {
  result: 'ready' | 'recorded' | 'skipped';
  /** 'ready', 'already published, recorded only', or the label the report groups a skip by. */
  gate: string;
  reasons: string[];
  series?: number;
  entityColumn?: string;
  /** The reviewer's override, when the entity decision went through it. */
  override?: PublishOverride;
  /**
   * `actor`: the user the alert runs as, when the publish switches it to the fallback service user.
   * `offset`: the query offset in minutes, when the publish raises it (before: none when absent).
   */
  diff: {
    query?: { before: string; after: string };
    fields: EventTemplateChange[];
    actor?: { before: string; after: string };
    offset?: { before?: number; after: number };
  };
  /** The value to write: present when ready, and on a server-validation skip. */
  value?: Record<string, unknown>;
  finalQuery?: string;
}

/** The report's label for an alert the entity decision sent back, by the binding check's outcome. */
const NO_ENTITY_GATE: Partial<Record<BindingOutcome['kind'], string>> = {
  'per-entity': 'no entity: would fire per resource, back for review',
  'too-many': `over the series cap once the entity is added`,
  skipped: 'no entity: the query shape cannot take one',
  error: 'no entity: the binding check failed',
  already: 'no entity: the binding check found one the publish cannot use',
};

/** The note a bound query carries, by the binding check's outcome. */
function bindingNote(kind: BindingOutcome['kind'], override?: PublishOverride): string {
  const added = `added \`${SOURCE_ID_DIM}\` to the split`;
  if (kind === 'per-entity') return `${added}; it now fires once per resource (publish_override "${overrideLabel('per-resource')}").`;
  if (kind === 'unverified') return `${added}; no data in the last 7 days to prove the alert's grain is unchanged.`;
  if (kind === 'bound') return `${added}; the series count is unchanged, so the alert's grain is too.`;
  return `${added} (${kind}${override ? `, publish_override "${overrideLabel(override)}"` : ''}).`;
}

export function overrideLabel(o: PublishOverride): string {
  return o === 'per-resource' ? PUBLISH_OVERRIDES[0] : PUBLISH_OVERRIDES[1];
}

export function clip(s: string, n = 300): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

/** The message a person needs from an API error: the server's own words, not the URL. */
export function errText(e: unknown): string {
  const fromBody = (body: string): string | undefined => {
    try {
      const j = JSON.parse(body) as {
        error?: { message?: string; details?: { errorMessage?: string }; constraintViolations?: Array<{ path?: string; message?: string }> };
      };
      const err = j.error;
      if (!err) return undefined;
      const violations = (err.constraintViolations ?? []).map((v) => `${v.path ? `${v.path}: ` : ''}${v.message ?? ''}`);
      return [err.details?.errorMessage ?? err.message, ...violations].filter(Boolean).join('; ') || undefined;
    } catch {
      return undefined;
    }
  };
  if (e instanceof DqlError) {
    const headline = e.notifications?.find((n) => n.severity === 'ERROR')?.message;
    return clip(headline ?? fromBody(e.body) ?? e.message);
  }
  if (e instanceof SettingsApiError || e instanceof DocumentApiError) {
    return `HTTP ${e.status}: ${clip(fromBody(e.body) ?? e.body)}`;
  }
  return clip((e as Error)?.message ?? String(e));
}

const SERVICE_USER_EMAIL = /@service\.sso\.dynatrace\.com$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The actor id for a fallback service user given as its id or its email
 * (`<id>@service.sso.dynatrace.com`). Alerts store the bare id. Empty: none.
 * Throws on anything else, so a typo never becomes an alert's run-as user.
 */
export function actorFromSetting(v: string | undefined): string | undefined {
  const s = (v ?? '').trim().replace(SERVICE_USER_EMAIL, '').toLowerCase();
  if (!s) return undefined;
  if (!UUID.test(s)) throw new Error(`"${v}" is not a service user id or service user email (<id>@service.sso.dynatrace.com)`);
  return s;
}

function actorOf(v: Record<string, unknown>): string | undefined {
  const a = (v.executionSettings as { actor?: unknown } | undefined)?.actor;
  return typeof a === 'string' && a ? a : undefined;
}

function withActor(v: Record<string, unknown>, actor: string): Record<string, unknown> {
  const out = structuredClone(v);
  out.executionSettings = { ...((out.executionSettings as Record<string, unknown> | undefined) ?? {}), actor };
  return out;
}

/** The server refused the user the alert runs as: it is not a service user, or not one the caller may use. */
function isActorRefused(e: unknown): boolean {
  if (!(e instanceof SettingsApiError) || e.status !== 400) return false;
  try {
    const j = JSON.parse(e.body) as { error?: { constraintViolations?: Array<{ path?: string; message?: string }> } };
    return (j.error?.constraintViolations ?? []).some(
      (v) => /executionSettings\/actor$/.test(v.path ?? '') && /not a valid service user/i.test(v.message ?? ''),
    );
  } catch {
    return false;
  }
}

/** Every column a run reports: record keys and the result type metadata. */
function columnsOf(r: DqlResult): Set<string> {
  const out = new Set<string>();
  for (const rec of r.records ?? []) for (const k of Object.keys(rec ?? {})) out.add(k);
  for (const t of r.types ?? []) for (const k of Object.keys(t?.mappings ?? {})) out.add(k);
  return out;
}

/** `{dims:x}` (in event.name, event.description) for each unresolved placeholder. */
function unresolvedText(unresolved: string[], props: EventProp[]): string {
  return unresolved
    .map((p) => {
      const keys = props.filter((x) => typeof x?.value === 'string' && x.value.includes(p)).map((x) => String(x.key ?? '?'));
      return keys.length ? `${p} (in ${keys.join(', ')})` : p;
    })
    .join(', ');
}

/** Run the checks for one alert. Throws only on an auth failure (`isAuthFailure`). */
export async function runPublishGates(input: GateInput, ctx: GateCtx): Promise<GateOutcome> {
  const { approved, liveQuery } = input;
  const value = input.live.value;
  const notes = [...input.notes];
  const out: GateOutcome = { result: 'skipped', gate: '', reasons: [], diff: { query: { before: liveQuery, after: approved }, fields: [] } };
  const skip = (gate: string, reason: string, withValue?: Record<string, unknown>): GateOutcome => {
    out.result = 'skipped';
    out.gate = gate;
    out.reasons = [reason, ...notes];
    if (withValue) out.value = withValue;
    return out;
  };

  // Every query text that ran without error; a final query that is none of
  // them runs once more before it can go out.
  const ranOk = new Set<string>();
  const run = async (q: string, windowMs: number): Promise<DqlResult> => {
    const r = await ctx.run(q, windowMs);
    ranOk.add(q);
    return r;
  };

  // Blocking lint.
  const blocking = lintQuery(approved).filter((f) => f.severity === 'blocking');
  if (blocking.length) {
    return skip('blocking lint', `blocking lint: ${blocking.map((f) => `${f.ruleId} (${clip(f.message, 160)})`).join('; ')}`);
  }

  // The approved query runs.
  let run2h: DqlResult;
  try {
    run2h = await run(approved, TWO_HOURS_MS);
  } catch (e) {
    if (isAuthFailure(e)) throw e;
    return skip('the query fails on the tenant', `the approved query fails on the tenant over the last 2 hours: ${errText(e)}`);
  }

  // The entity. One 7-day run per query text, shared by the binding check and
  // the column read below.
  const runs7d = new Map<string, Promise<DqlResult>>();
  const run7d = (q: string): Promise<DqlResult> => {
    let p = runs7d.get(q);
    if (!p) {
      p = run(q, SEVEN_DAYS_MS);
      runs7d.set(q, p);
    }
    return p;
  };
  let finalQuery = approved;
  let entityColumn = emittedEntityColumn(approved);
  if (!entityColumn) {
    const outcome = await resolveBinding(approved, async (q) => (await run7d(q)).records.length, 'the last 7 days');
    const decision = decideEntity(outcome, input.override);
    if (input.override) out.override = input.override;
    if (decision.action === 'skip') return skip(NO_ENTITY_GATE[outcome.kind] ?? `no entity (${outcome.kind})`, decision.reason);
    if (decision.action === 'use-bound') {
      finalQuery = decision.query;
      entityColumn = emittedEntityColumn(finalQuery);
      if (!entityColumn) {
        return skip('no entity: binding not readable', 'the binding check added an entity the publish cannot find in the query, so it goes back for review.');
      }
      notes.push(bindingNote(outcome.kind, input.override));
    } else {
      notes.push(`published without an entity (publish_override "${overrideLabel('without-entity')}").`);
    }
  } else if (input.override) {
    notes.push(`publish_override "${overrideLabel(input.override)}" not needed: the query already emits \`${entityColumn}\`.`);
  }

  // The series cap, at the scale Davis evaluates: the last 2 hours of the query
  // to publish (the earlier 2-hour run when no entity was added).
  let final2h: DqlResult;
  if (finalQuery === approved) {
    final2h = run2h;
  } else {
    try {
      final2h = await run(finalQuery, TWO_HOURS_MS);
    } catch (e) {
      if (isAuthFailure(e)) throw e;
      return skip('the query fails on the tenant', `the query to publish fails on the tenant over the last 2 hours: ${errText(e)}`);
    }
  }
  out.series = final2h.records.length;
  if (final2h.records.length > DAVIS_SERIES_CAP) {
    return skip('over the series cap', `produces more than ${CAP_TEXT} series over the last 2 hours, the most one Davis detector monitors.`);
  }

  // The columns the query emits: its 7-day run, else its 2-hour run, else its text.
  let columns: Set<string>;
  try {
    columns = columnsOf(await run7d(finalQuery));
  } catch (e) {
    if (isAuthFailure(e)) throw e;
    columns = columnsOf(final2h);
    notes.push(`the 7-day run failed (${errText(e)}), so the columns come from the 2-hour run.`);
  }
  if (!columns.size) columns = columnsOf(final2h);
  let columnsFromRun = true;
  if (!columns.size) {
    columns = staticColumns(finalQuery);
    columnsFromRun = false;
    notes.push('no data to read the columns from; event fields were checked against the columns the query text names.');
  }
  // The binding property names the entity column, so a run whose output lacks
  // it (a later `fields` dropped it) would publish an alert attached to nothing.
  // Columns read from the text cannot show that, so only a run is held to it.
  if (columnsFromRun && entityColumn && !columns.has(entityColumn)) {
    return skip('the output drops its entity column', `the query's output drops its entity column (${entityColumn}); keep it in the final fields`);
  }

  // Every event field reads a column the query emits.
  const liveProps = (value.eventTemplate as { properties?: unknown } | undefined)?.properties;
  const props: EventProp[] = Array.isArray(liveProps) ? liveProps : [];
  const mapped = mapEventFields(props, {
    columns,
    entityColumn,
    withoutEntity: input.override === 'without-entity',
  });
  out.entityColumn = entityColumn;
  out.diff.fields = mapped.changes;

  // The columns the event fields read that the query does not emit yet: the
  // entity's name, then aliases for column names with whitespace in them.
  if (mapped.nameColumn && entityColumn && !columns.has(mapped.nameColumn)) {
    finalQuery = withNodeNameColumn(finalQuery, entityColumn);
  }
  const aliases = mapped.aliases.filter((a) => !columns.has(a.alias));
  if (aliases.length) {
    finalQuery = withColumnAliases(finalQuery, aliases);
    notes.push(`event fields read ${aliases.map((a) => `\`${a.column}\` as ${a.alias}`).join(', ')}: a column name with whitespace is not known to fill a placeholder.`);
  }
  out.diff.query = { before: liveQuery, after: finalQuery };
  out.finalQuery = finalQuery;

  if (mapped.unresolved.length) {
    return skip(
      'event field names a column the query does not emit',
      `event fields name columns the approved query does not emit: ${unresolvedText(mapped.unresolved, props)}. ` +
        'Make the query emit the column, in the review notebook.',
    );
  }
  if (mapped.emptied.length) {
    return skip(
      'removing the entity placeholders leaves a field empty',
      `removing the entity placeholders leaves ${mapped.emptied.join(', ')} empty; reword it in the detector`,
    );
  }

  // The added columns never ran: run the query that would go out once.
  if (!ranOk.has(finalQuery)) {
    try {
      await run(finalQuery, TWO_HOURS_MS);
    } catch (e) {
      if (isAuthFailure(e)) throw e;
      return skip('the query fails on the tenant', `the query to publish fails on the tenant over the last 2 hours: ${errText(e)}`);
    }
  }

  // The value; nothing to write when live already has it; else the server's
  // own validation of it.
  let newValue: Record<string, unknown>;
  try {
    newValue = buildPublishValue(value, finalQuery, mapped.props);
  } catch (e) {
    return skip('the alert has no query input', errText(e));
  }

  if (hasPublishedValue(value, newValue)) {
    out.result = 'recorded';
    out.gate = 'already published, recorded only';
    out.reasons = ['already published: the live alert already has the query, event fields and query offset a publish would write, so it is recorded, not written again.', ...notes];
    return out;
  }
  const offsetBefore = queryOffsetOf(value);
  const offsetAfter = queryOffsetOf(newValue);
  if (offsetAfter !== undefined && offsetAfter !== offsetBefore) {
    out.diff.offset = offsetBefore === undefined ? { after: offsetAfter } : { before: offsetBefore, after: offsetAfter };
    notes.push(
      `waits ${offsetAfter} minutes for late data (query offset; it had ${offsetBefore === undefined ? 'none' : `${offsetBefore} minutes`}): data from the new AWS integration reaches Davis about 5 minutes later than classic did, and without the wait a short window, such as 3 bad minutes out of 5, never fills.`,
    );
  }
  if (input.alreadyRunsApproved) {
    const queryChanges = liveQuery.trim() !== finalQuery.trim();
    notes.unshift(
      queryChanges
        ? 'the live alert already runs the approved query; this publish adds only what the entity binding and event fields need, and updates the event fields.'
        : publishedPartsEqual(value, newValue)
          ? 'query-offset-only update: the live alert already runs the approved query with these event fields; this publish sets its query offset only.'
          : 'event-field-only update: the live alert already runs the approved query; this publish changes its event fields only.',
    );
  }

  const validate = (v: Record<string, unknown>) =>
    ctx.validate(input.objectId, { value: v, updateToken: input.live.updateToken, schemaVersion: input.live.schemaVersion });
  try {
    await validate(newValue);
  } catch (e) {
    if (isAuthFailure(e)) throw e;
    const actor = actorOf(newValue);
    const fallback = ctx.fallbackActor;
    if (!isActorRefused(e) || (fallback && fallback === actor)) {
      return skip('server validation failed', `server validation failed: ${errText(e)}`, newValue);
    }
    if (!fallback) {
      return skip(
        'runs as a person',
        `server validation failed: ${errText(e)}. The alert runs as ${actor ?? 'a user'}, not a service user, and no fallback service user is set to run it as instead.`,
        newValue,
      );
    }
    const switched = withActor(newValue, fallback);
    try {
      await validate(switched);
    } catch (e2) {
      if (isAuthFailure(e2)) throw e2;
      return skip(
        'server validation failed',
        `server validation failed: as ${actor ?? 'its own user'}, ${errText(e)}; as the fallback service user ${fallback}, ${errText(e2)}`,
        switched,
      );
    }
    newValue = switched;
    out.diff.actor = { before: actor ?? '', after: fallback };
    notes.unshift(
      `runs as the service user ${fallback} from now on, instead of ${actor ?? 'its own user'}: Dynatrace lets the app save an alert only when it runs as a service user. Its query now reads data with that service user's access.`,
    );
  }

  out.result = 'ready';
  out.gate = 'ready';
  out.reasons = notes;
  out.value = newValue;
  return out;
}
