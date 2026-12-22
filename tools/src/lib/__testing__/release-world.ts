/**
 * Test fixtures for lib/alert-release.ts: an in-memory tenant (batch notebooks,
 * live alerts, audit log, release log) behind a ReleaseCtx.
 */
import type { ReleaseCtx } from '../alert-release.ts';
import { planCardSync, queryHash } from '../approval-sync.ts';
import { buildDetectorNotebook, type DetectorReviewItem } from '../detector-notebook.ts';
import { toBizEvent, toOwnerBizEvent, type OwnerEntry, type ReleaseEntry } from '../release-log.ts';
import { DEFAULT_THRESHOLDS } from '../health-flags.ts';
import { SettingsApiError } from '../../dynatrace/settings.ts';
import type { DqlResult } from '../../dynatrace/dql.ts';

export const APP = 'svc-user-1';
export const OWNER = 'owner-7';
export const BASE = 'https://nic55601.apps.dynatrace.com';
export const NB = 'nb-07';
export const CREATED = '2026-10-10T00:00:00.000Z';
export const NOW = new Date('2026-11-24T12:00:00.000Z');
export const SECRET = 'a-very-long-random-signing-secret-0123456789';

export const CLASSIC = 'timeseries v = avg(cloud.aws.sqs.messages_visible)';
export const APPROVED =
  'timeseries v = avg(`cloud.aws.sqs.ApproximateNumberOfMessagesVisible.By.QueueName`), by:{dt.smartscape_source.id}';
export const OWNER_Q = 'timeseries v = max(cloud.aws.sqs.messages_visible)';

export function detectorValue(query: string, threshold = '100'): Record<string, unknown> {
  return {
    enabled: true,
    title: 'Queue backlog',
    analyzer: { name: 'StaticThreshold', input: [{ key: 'query', value: query }, { key: 'threshold', value: threshold }] },
    eventTemplate: { properties: [{ key: 'event.name', value: 'Backlog' }, { key: 'dt.smartscape_source.id', value: '{dt.smartscape_source.id}' }] },
  };
}

function item(objectId: string, rewritten: string): DetectorReviewItem {
  return {
    objectId,
    title: `Alert ${objectId}`,
    original: CLASSIC,
    rewritten,
    thresholdAction: { kind: 'unchanged', reason: 'swap' },
    eventTemplateChanges: [],
    warnings: [],
    bucket: 'clean',
  };
}

/**
 * A batch notebook whose cards are synced from `decisions` (objectId → sheet
 * decision, override). Each tile holds APPROVED unless `queries` says otherwise;
 * the sync stamps the hash of that query.
 */
export async function notebook(
  ids: string[],
  decisions: Record<string, { decision: string; override?: string; notes?: string } | undefined>,
  queries: Record<string, string> = {},
) {
  const content = buildDetectorNotebook('batch-07', ids.map((id) => item(id, queries[id] ?? APPROVED))) as unknown as {
    sections: Array<Record<string, unknown>>;
  };
  for (const s of content.sections) {
    const id = String(s.id ?? '');
    if (!id.startsWith('review-')) continue;
    const objectId = id.slice('review-'.length);
    const d = decisions[objectId];
    if (!d) continue;
    const plan = planCardSync(String(s.markdown), { decision: d.decision, override: d.override, reviewer: 'Alex', notes: d.notes }, {
      date: '2026-11-24',
      nowIso: '2026-11-24T08:00:00.000Z',
      queryHash: await queryHash(queries[objectId] ?? APPROVED),
      force: false,
    });
    if (plan.action === 'write') s.markdown = plan.markdown;
  }
  return content;
}

export interface World {
  docs: Array<{ id: string; name: string; modificationInfo: { createdTime: string } }>;
  content: Record<string, { sections: Array<Record<string, unknown>> }>;
  live: Map<string, { value: Record<string, unknown>; updateToken?: string; schemaVersion?: string }>;
  audit: Array<Record<string, unknown>>;
  log: ReleaseEntry[];
  /** Batch-owner entries of the release log. */
  owners?: OwnerEntry[];
  /** Reading this notebook throws the returned error. */
  docError?: (id: string) => unknown;
  /** Rows a query run returns (timeseries runs, health queries). */
  rows?: (q: string, windowMs?: number) => Record<string, unknown>[];
  puts: Array<{ id: string; body: { value: Record<string, unknown>; updateToken?: string }; validateOnly: boolean }>;
  ingested: Array<Record<string, unknown>>;
  /** Called on every PUT before it is applied; return an error to throw it (after `store`, if set). */
  putError?: (n: number, validateOnly: boolean, body: { value: Record<string, unknown> }) => unknown;
  /** Store this instead of the sent value on a real PUT (the server changed it). */
  storeTransform?: (value: Record<string, unknown>) => Record<string, unknown>;
  /** A real PUT stores its value even when putError then throws (an answer lost after the write landed). */
  storeBeforeError?: boolean;
  ingestError?: unknown;
  dqlHang?: boolean;
  dqlError?: unknown;
  getError?: (id: string) => unknown;
}

export function world(partial: Partial<World> = {}): World {
  return {
    docs: [{ id: NB, name: '[MIGRATION REVIEW] AWS alerts — batch-07', modificationInfo: { createdTime: CREATED } }],
    content: {},
    live: new Map(),
    audit: [],
    log: [],
    puts: [],
    ingested: [],
    ...partial,
  };
}

export function auditRow(timestamp: string, userId: string, id: string, before: Record<string, unknown>, after: Record<string, unknown>) {
  return { timestamp, 'event.type': 'UPDATE', 'user.id': userId, oid: id, before: JSON.stringify(before), after: JSON.stringify(after) };
}

export const entry = (action: ReleaseEntry['action'], at: string, objectId: string, extra: Partial<ReleaseEntry> = {}): ReleaseEntry => ({
  action,
  at,
  tenant: 'nic55601',
  batch: 'batch-07',
  objectId,
  title: 't',
  operatorId: 'op-2',
  operatorName: 'Kim Other',
  appVersion: '0.1.0',
  ...extra,
});

export function ctxOf(w: World, operator = { id: 'op-1', name: 'Sam Operator' }, extra: Partial<ReleaseCtx> = {}): ReleaseCtx {
  let putCount = 0;
  return {
    settings: {
      getObject: async (id: string) => {
        const err = w.getError?.(id);
        if (err) throw err;
        const l = w.live.get(id);
        if (!l) throw new SettingsApiError(404, `/settings/objects/${id}`, '{"error":{"code":404}}');
        return { objectId: id, value: structuredClone(l.value), updateToken: l.updateToken ?? 'tok-1', schemaVersion: l.schemaVersion ?? '1.0.16' };
      },
      putObject: async (id, body, opts = {}) => {
        putCount++;
        const validateOnly = !!opts.validateOnly;
        w.puts.push({ id, body: structuredClone(body), validateOnly });
        const err = w.putError?.(putCount, validateOnly, body);
        const store = () => {
          const l = w.live.get(id)!;
          l.value = structuredClone(w.storeTransform ? w.storeTransform(body.value) : body.value);
          l.updateToken = `tok-${putCount + 1}`;
        };
        if (err) {
          if (!validateOnly && w.storeBeforeError) store();
          throw err;
        }
        if (!validateOnly) store();
      },
    },
    documents: {
      listAllDocuments: async () => w.docs as never,
      getDocumentFull: async (id: string) => {
        const err = w.docError?.(id);
        if (err) throw err;
        const d = w.docs.find((x) => x.id === id)!;
        return { metadata: { ...d, version: 1 }, content: structuredClone(w.content[id]), contentRaw: '' } as never;
      },
    },
    dql: async (query: string, windowMs?: number): Promise<DqlResult> => {
      if (w.dqlHang) return new Promise(() => {});
      if (w.dqlError) throw w.dqlError;
      if (query.startsWith('fetch dt.system.events') && query.includes('AUDIT_EVENT')) return { records: w.audit };
      if (query.startsWith('fetch bizevents')) return { records: [...w.log.map(toBizEvent), ...(w.owners ?? []).map(toOwnerBizEvent)] };
      return { records: (w.rows ?? (() => [{ 'dt.smartscape_source.id': 'X', v: [1] }]))(query, windowMs) };
    },
    ingest: async (events) => {
      if (w.ingestError) throw w.ingestError;
      w.ingested.push(...events);
    },
    appUserId: APP,
    signingSecret: SECRET,
    tenant: 'nic55601',
    appVersion: '0.1.0',
    baseUrl: BASE,
    operator,
    thresholds: DEFAULT_THRESHOLDS,
    now: () => NOW,
    ...extra,
  };
}
