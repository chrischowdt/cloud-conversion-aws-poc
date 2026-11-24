import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { listBatches, loadBatch, type ReleaseCtx } from './alert-release.ts';
import { planCardSync, queryHash } from './approval-sync.ts';
import { buildDetectorNotebook, type DetectorReviewItem } from './detector-notebook.ts';
import { toBizEvent, type ReleaseEntry } from './release-log.ts';
import { DEFAULT_THRESHOLDS } from './health-flags.ts';
import { SettingsApiError } from '../dynatrace/settings.ts';
import type { DqlResult } from '../dynatrace/dql.ts';

// The release app's logic over an injected tenant: notebooks, live alerts, the
// audit log and the release log are all fakes here.

export const APP = 'svc-user-1';
export const OWNER = 'owner-7';
export const BASE = 'https://nic55601.apps.dynatrace.com';
export const NB = 'nb-07';
export const CREATED = '2026-10-10T00:00:00.000Z';
export const NOW = new Date('2026-11-24T12:00:00.000Z');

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

function item(objectId: string, rewritten = APPROVED): DetectorReviewItem {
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

/** A batch notebook whose cards are synced from `decisions` (objectId → sheet decision, override). */
export async function notebook(ids: string[], decisions: Record<string, { decision: string; override?: string } | undefined>) {
  const content = buildDetectorNotebook('batch-07', ids.map((id) => item(id))) as unknown as { sections: Array<Record<string, unknown>> };
  const hash = await queryHash(APPROVED);
  for (const s of content.sections) {
    const id = String(s.id ?? '');
    if (!id.startsWith('review-')) continue;
    const d = decisions[id.slice('review-'.length)];
    if (!d) continue;
    const plan = planCardSync(String(s.markdown), { decision: d.decision, override: d.override, reviewer: 'Alex' }, {
      date: '2026-11-24',
      nowIso: '2026-11-24T08:00:00.000Z',
      queryHash: hash,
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
  /** Rows a timeseries run returns. */
  rows?: (q: string, windowMs?: number) => Record<string, unknown>[];
  puts: Array<{ id: string; body: { value: Record<string, unknown>; updateToken?: string }; validateOnly: boolean }>;
  ingested: Array<Record<string, unknown>>;
  putError?: (n: number, validateOnly: boolean) => unknown;
  ingestError?: unknown;
  dqlHang?: boolean;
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

export function ctxOf(w: World, operator = { id: 'op-1', name: 'Sam Operator' }): ReleaseCtx {
  let putCount = 0;
  return {
    settings: {
      getObject: async (id: string) => {
        const l = w.live.get(id);
        if (!l) throw new SettingsApiError(404, `/settings/objects/${id}`, '{"error":{"code":404}}');
        return { objectId: id, value: structuredClone(l.value), updateToken: l.updateToken ?? 'tok-1', schemaVersion: l.schemaVersion ?? '1.0.16' };
      },
      putObject: async (id, body, opts = {}) => {
        putCount++;
        w.puts.push({ id, body: structuredClone(body), validateOnly: !!opts.validateOnly });
        const err = w.putError?.(putCount, !!opts.validateOnly);
        if (err) throw err;
        if (!opts.validateOnly) {
          const l = w.live.get(id)!;
          l.value = structuredClone(body.value);
          l.updateToken = `tok-${putCount + 1}`;
        }
      },
    },
    documents: {
      listAllDocuments: async () => w.docs as never,
      getDocumentFull: async (id: string) => {
        const d = w.docs.find((x) => x.id === id)!;
        return { metadata: { ...d, version: 1 }, content: structuredClone(w.content[id]), contentRaw: '' } as never;
      },
    },
    dql: async (query: string, windowMs?: number): Promise<DqlResult> => {
      if (w.dqlHang) return new Promise(() => {});
      if (query.startsWith('fetch dt.system.events') && query.includes('AUDIT_EVENT')) return { records: w.audit };
      if (query.startsWith('fetch bizevents')) return { records: w.log.map(toBizEvent) };
      if (query.startsWith('fetch dt.system.events')) return { records: [] };
      if (query.startsWith('fetch dt.davis.events')) return { records: [] };
      return { records: (w.rows ?? (() => [{ 'dt.smartscape_source.id': 'X', v: [1] }]))(query, windowMs) };
    },
    ingest: async (events) => {
      if (w.ingestError) throw w.ingestError;
      w.ingested.push(...events);
    },
    appUserId: APP,
    signingSecret: 'a-very-long-random-signing-secret-0123456789',
    tenant: 'nic55601',
    appVersion: '0.1.0',
    baseUrl: BASE,
    operator,
    thresholds: DEFAULT_THRESHOLDS,
    now: () => NOW,
  };
}

const entry = (action: ReleaseEntry['action'], at: string, objectId: string, extra: Partial<ReleaseEntry> = {}): ReleaseEntry => ({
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

describe('listBatches', () => {
  it('lists batch notebooks by number', async () => {
    const w = world({
      docs: [
        { id: 'nb-10', name: '[MIGRATION REVIEW] AWS alerts — batch-10', modificationInfo: { createdTime: CREATED } },
        { id: 'nb-02', name: '[MIGRATION REVIEW] AWS alerts — batch-02', modificationInfo: { createdTime: CREATED } },
      ],
    });
    assert.deepEqual((await listBatches(ctxOf(w))).map((b) => [b.batch, b.notebookId]), [['batch-02', 'nb-02'], ['batch-10', 'nb-10']]);
  });

  it('two notebooks with one batch name are a problem, not a pick', async () => {
    const w = world({
      docs: [
        { id: 'nb-a', name: '[MIGRATION REVIEW] AWS alerts — batch-07', modificationInfo: { createdTime: CREATED } },
        { id: 'nb-b', name: '[MIGRATION REVIEW] AWS alerts — batch-07', modificationInfo: { createdTime: CREATED } },
      ],
    });
    const [b] = await listBatches(ctxOf(w));
    assert.equal(b!.batch, 'batch-07');
    assert.match(b!.problem ?? '', /two notebooks named batch-07/);
    const view = await loadBatch('batch-07', ctxOf(w));
    assert.match(view.ref.problem ?? '', /two notebooks/);
    assert.deepEqual(view.alerts, []);
  });

  it('a batch with no notebook is a problem', async () => {
    const view = await loadBatch('batch-99', ctxOf(world()));
    assert.match(view.ref.problem ?? '', /no notebook/);
  });
});

describe('loadBatch states', () => {
  const ids = ['a-missing', 'a-notsynced', 'a-needs', 'a-pub', 'a-pubaudit', 'a-owner', 'a-signedoff', 'a-rolled', 'a-ready'];
  async function setup() {
    const ready = { decision: 'Ready To Publish' };
    const w = world({
      content: {
        [NB]: await notebook(ids, {
          'a-missing': ready,
          'a-needs': { decision: 'Needs Review' },
          'a-pub': ready,
          'a-pubaudit': ready,
          'a-owner': ready,
          'a-signedoff': { decision: 'Ready To Publish', override: 'Owner change reviewed' },
          'a-rolled': ready,
          'a-ready': ready,
        }),
      },
    });
    const published = `${APPROVED}\n| fieldsAdd x = 1`; // the app added columns, so live != tile text
    w.live.set('a-notsynced', { value: detectorValue(CLASSIC) });
    w.live.set('a-needs', { value: detectorValue(CLASSIC) });
    w.live.set('a-pub', { value: detectorValue(APPROVED) });
    w.live.set('a-pubaudit', { value: detectorValue(published) });
    w.live.set('a-owner', { value: detectorValue(OWNER_Q) });
    w.live.set('a-signedoff', { value: detectorValue(OWNER_Q) });
    w.live.set('a-rolled', { value: detectorValue(CLASSIC) });
    w.live.set('a-ready', { value: detectorValue(CLASSIC) });
    w.audit = [
      auditRow('2026-11-20T10:00:00Z', APP, 'a-pubaudit', detectorValue(CLASSIC), detectorValue(published)),
      auditRow('2026-10-20T10:00:00Z', OWNER, 'a-owner', detectorValue(CLASSIC), detectorValue(OWNER_Q)),
      auditRow('2026-10-20T10:00:00Z', OWNER, 'a-signedoff', detectorValue(CLASSIC), detectorValue(OWNER_Q)),
      auditRow('2026-11-21T10:00:00Z', APP, 'a-rolled', detectorValue(CLASSIC), detectorValue(published)),
      auditRow('2026-11-22T10:00:00Z', APP, 'a-rolled', detectorValue(published), detectorValue(CLASSIC)),
    ];
    w.log = [entry('published', '2026-11-21T10:00:00Z', 'a-rolled'), entry('rollback', '2026-11-22T10:00:00Z', 'a-rolled')];
    return w;
  }

  it('states: missing, not-approved, published by approved query, published by the app\'s own audit write, changed-by-owner, owner sign-off clears drift up to its date, rolled-back, ready', async () => {
    const view = await loadBatch('batch-07', ctxOf(await setup()));
    const states = Object.fromEntries(view.alerts.map((a) => [a.objectId, a.state]));
    assert.deepEqual(states, {
      'a-missing': 'missing',
      'a-notsynced': 'not-approved',
      'a-needs': 'not-approved',
      'a-pub': 'published',
      'a-pubaudit': 'published',
      'a-owner': 'changed-by-owner',
      'a-signedoff': 'ready',
      'a-rolled': 'rolled-back',
      'a-ready': 'ready',
    });
    const owner = view.alerts.find((a) => a.objectId === 'a-owner')!;
    assert.match(owner.reason ?? '', /changed by owner-7 on 2026-10-20/);
    assert.match(view.alerts.find((a) => a.objectId === 'a-notsynced')!.reason ?? '', /not synced/);
    assert.equal(view.syncedAt, undefined);
    assert.equal(owner.cardUrl, `${BASE}/ui/apps/dynatrace.notebooks/notebook/${NB}#review-a-owner`);
    assert.ok(owner.settingsUrl.startsWith(BASE));
  });

  it('state comes from the live alert when the release log is empty', async () => {
    const w = await setup();
    w.log = [];
    const view = await loadBatch('batch-07', ctxOf(w));
    assert.equal(view.alerts.find((a) => a.objectId === 'a-pubaudit')!.state, 'published');
    assert.equal(view.alerts.find((a) => a.objectId === 'a-rolled')!.state, 'ready', 'rolled back by the app, classic again: ready to publish');
  });

  it('in progress by another operator within 30 minutes', async () => {
    const w = await setup();
    w.log.push(entry('checked', '2026-11-24T11:50:00Z', 'a-ready'));
    const view = await loadBatch('batch-07', ctxOf(w));
    assert.deepEqual(view.inProgressBy, { name: 'Kim Other', since: '2026-11-24T11:50:00Z' });
    const mine = await loadBatch('batch-07', ctxOf(w, { id: 'op-2', name: 'Kim Other' }));
    assert.equal(mine.inProgressBy, undefined);
    w.log[w.log.length - 1]!.at = '2026-11-24T11:00:00Z';
    assert.equal((await loadBatch('batch-07', ctxOf(w))).inProgressBy, undefined);
  });
});
