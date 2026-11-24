import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { listBatches, loadBatch } from './alert-release.ts';
import {
  APP,
  APPROVED,
  BASE,
  CLASSIC,
  CREATED,
  NB,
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
