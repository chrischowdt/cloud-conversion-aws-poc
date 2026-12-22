import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { batchSummaries, listBatches, loadBatch, setBatchOwner, settingsUrl } from './alert-release.ts';
import { queryHash } from './approval-sync.ts';
import {
  APP,
  APPROVED,
  BASE,
  CLASSIC,
  CREATED,
  NB,
  NOW,
  OWNER,
  OWNER_Q,
  auditRow,
  ctxOf,
  detectorValue,
  entry,
  notebook,
  world,
} from './__testing__/release-world.ts';

// The release app's batch view over an injected tenant: notebooks, live alerts,
// the audit log and the release log are all fakes (__testing__/release-world.ts).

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
          'a-ready': { decision: 'Ready To Publish', notes: 'Raised the threshold to 5\nchecked 3 tiles' },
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

  it("carries the reviewer's notes from the card", async () => {
    const view = await loadBatch('batch-07', ctxOf(await setup()));
    assert.equal(view.alerts.find((a) => a.objectId === 'a-ready')!.notes, 'Raised the threshold to 5 / checked 3 tiles');
    assert.equal(view.alerts.find((a) => a.objectId === 'a-pub')!.notes, undefined);
  });

  it('state comes from the live alert when the release log is empty', async () => {
    const w = await setup();
    w.log = [];
    const view = await loadBatch('batch-07', ctxOf(w));
    assert.equal(view.alerts.find((a) => a.objectId === 'a-pubaudit')!.state, 'published');
    assert.equal(view.alerts.find((a) => a.objectId === 'a-rolled')!.state, 'ready', 'rolled back by the app, classic again: ready to publish');
  });

  it("a check's recorded entry with no hash doesn't hide the publish logged before it", async () => {
    // BSY, 2026-12-22: published by the app, then a check logged "recorded"
    // without a query hash. Only the log can prove it here: no audit row.
    const w = await setup();
    const published = `${APPROVED}\n| fieldsAdd x = 1`;
    w.audit = w.audit.filter((r) => r.oid !== 'a-pubaudit');
    w.log = [
      entry('published', '2026-11-20T10:00:00Z', 'a-pubaudit', { queryHash: await queryHash(published) }),
      entry('recorded', '2026-11-20T10:01:00Z', 'a-pubaudit'),
    ];
    const view = await loadBatch('batch-07', ctxOf(w));
    assert.equal(view.alerts.find((a) => a.objectId === 'a-pubaudit')!.state, 'published');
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

describe('settingsUrl', () => {
  it('opens the alert in the Settings app through its open_settings intent', () => {
    const id = 'vu9U3hXa3q0AAAABAB9idWlsdGluOmRhdmlzLmFub21hbHktZGV0ZWN0b3JzAAZ0ZW5hbnQABnRlbmFudAAkMjIzYmVkOWMtZTc5YS0zNjMyLTg3MDYtYjU2OTQ0NjljMTIyvu9U3hXa3q0';
    assert.equal(
      settingsUrl(BASE, id),
      `${BASE}/ui/intent/dynatrace.settings/open_settings#%7B%22settings.itemId%22%3A%22all-alerts%22%2C%22settings.initParams%22%3A%7B%22dt.settings.object_id%22%3A%22${id}%22%2C%22dt.settings.schema_id%22%3A%22builtin%3Adavis.anomaly-detectors%22%7D%7D`,
    );
  });
});

describe('batchSummaries', () => {
  const ready = { decision: 'Ready To Publish' };
  const doc = (n: string, id = `nb-${n}`) => ({ id, name: `[MIGRATION REVIEW] AWS alerts — batch-${n}`, modificationInfo: { createdTime: CREATED } });
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

  async function setup() {
    const w = world({
      docs: [doc('07'), doc('08'), doc('09'), doc('10'), doc('11', 'nb-11a'), doc('11', 'nb-11b'), doc('12'), doc('13')],
      content: {
        'nb-07': await notebook(['a1', 'a2', 'a3', 'a4', 'a5'], { a1: ready, a2: ready, a4: ready, a5: ready }),
        'nb-08': await notebook(['b1', 'b2'], { b1: ready, b2: ready }),
        'nb-09': await notebook(['c1'], {}),
        'nb-10': await notebook(['d1', 'd2'], { d1: ready }),
        'nb-12': await notebook(['e1'], { e1: ready }),
      },
      docError: (id) => (id === 'nb-13' ? new Error('Document API 403') : undefined),
    });
    w.log = [
      entry('published', '2026-11-25T10:00:00Z', 'a1'),
      entry('published', '2026-11-25T10:00:00Z', 'a4'),
      entry('rollback', '2026-11-26T10:00:00Z', 'a4'),
      entry('recorded', '2026-11-26T11:00:00Z', 'a5', { operatorName: 'Ana Lima' }),
      entry('checked', minutesAgo(120), 'b1', { batch: 'batch-08' }),
      entry('published', '2026-11-25T10:00:00Z', 'd1', { batch: 'batch-10' }),
      entry('checked', minutesAgo(10), 'e1', { batch: 'batch-12' }),
    ];
    w.owners = [
      { at: '2026-11-30T09:00:00Z', tenant: 'nic55601', batch: 'batch-08', owner: 'NOC east', operatorId: 'op-1', operatorName: 'Sam Operator', appVersion: '0.1.1' },
    ];
    return w;
  }

  it('counts each batch from its cards and the release log, and says how far it got', async () => {
    const rows = await batchSummaries(ctxOf(await setup()));
    const view = Object.fromEntries(
      rows.map((r) => [r.ref.batch, [r.progress, r.alerts, r.approved, r.published, r.rolledBack, r.waiting]]),
    );
    assert.deepEqual(view, {
      'batch-07': ['in-progress', 5, 1, 2, 1, 1],
      'batch-08': ['not-started', 2, 2, 0, 0, 0],
      'batch-09': ['waiting-for-approval', 1, 0, 0, 0, 1],
      'batch-10': ['released', 2, 0, 1, 0, 1],
      'batch-11': ['problem', 0, 0, 0, 0, 0],
      'batch-12': ['in-progress', 1, 1, 0, 0, 0],
      'batch-13': ['problem', 0, 0, 0, 0, 0],
    });
  });

  it('carries the last activity, the owner, and why a batch is a problem', async () => {
    const rows = await batchSummaries(ctxOf(await setup()));
    const by = (b: string) => rows.find((r) => r.ref.batch === b)!;
    assert.deepEqual(by('batch-07').lastActivity, { action: 'recorded', by: 'Ana Lima', at: '2026-11-26T11:00:00Z', title: 't' });
    assert.equal(by('batch-08').lastActivity?.action, 'checked');
    assert.deepEqual(by('batch-08').owner, { owner: 'NOC east', by: 'Sam Operator', at: '2026-11-30T09:00:00Z' });
    assert.equal(by('batch-07').owner, undefined);
    assert.match(by('batch-11').ref.problem ?? '', /two notebooks/);
    assert.match(by('batch-13').error ?? '', /403/);
  });

  it('reads at most five notebooks at a time: each carries megabytes of stored results, and a function has 256 MB', async () => {
    const nums = Array.from({ length: 12 }, (_, i) => String(i + 20));
    const content: Record<string, Awaited<ReturnType<typeof notebook>>> = {};
    for (const n of nums) content[`nb-${n}`] = await notebook([`x${n}`], {});
    const ctx = ctxOf(world({ docs: nums.map((n) => doc(n)), content }));
    const read = ctx.documents.getDocumentFull.bind(ctx.documents);
    let inFlight = 0;
    let most = 0;
    ctx.documents.getDocumentFull = async (id, admin) => {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return read(id, admin);
    };
    const rows = await batchSummaries(ctx);
    assert.equal(rows.length, 12);
    assert.equal(most, 5);
  });

  it('no batches, no queries', async () => {
    const w = world({ docs: [] });
    w.dqlError = new Error('should not query');
    assert.deepEqual(await batchSummaries(ctxOf(w)), []);
  });
});

describe('setBatchOwner', () => {
  it('logs the owner as the operator and returns it', async () => {
    const w = world();
    const r = await setBatchOwner('batch-07', '  NOC   east ', ctxOf(w));
    assert.deepEqual(r, { owner: { owner: 'NOC east', by: 'Sam Operator', at: NOW.toISOString() } });
    assert.equal(w.ingested.length, 1);
    assert.equal(w.ingested[0]!['event.type'], 'batch-owner');
    assert.equal(w.ingested[0]!['cct.owner'], 'NOC east');
    assert.equal(w.ingested[0]!['cct.operator.id'], 'op-1');
  });

  it('an empty owner clears it', async () => {
    const w = world();
    assert.deepEqual(await setBatchOwner('batch-07', '', ctxOf(w)), {});
    assert.equal(w.ingested[0]!['cct.owner'], '');
  });

  it('refuses a bad batch or owner, and writes nothing', async () => {
    const w = world();
    await assert.rejects(setBatchOwner('batch-07"', 'x', ctxOf(w)), /batch/);
    await assert.rejects(setBatchOwner('batch-07', 42 as unknown as string, ctxOf(w)), /owner/);
    assert.equal(w.ingested.length, 0);
  });
});
