import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runSyncApprovals, type SyncApprovalsDeps } from './sync-alert-approvals.ts';
import { buildDetectorNotebook, type DetectorReviewItem } from '../lib/detector-notebook.ts';
import { parseSyncLine } from '../lib/approval-sync.ts';
import { parseReviewCard } from '../lib/detector-notebook-read.ts';
import { DocumentApiError } from '../dynatrace/document.ts';

// sync-alert-approvals against an in-memory notebook: what it plans, what it
// writes, and the guards (version lock, re-read check, 409 retry).

const A = 'alert-a';
const B = 'alert-b';
const NB = 'nb-1';

function item(objectId: string, title: string): DetectorReviewItem {
  return {
    objectId,
    title,
    original: 'timeseries v = avg(cloud.aws.sqs.messages_visible)',
    rewritten: 'timeseries v = avg(`cloud.aws.sqs.ApproximateNumberOfMessagesVisible.By.QueueName`)',
    thresholdAction: { kind: 'unchanged', reason: 'swap' },
    eventTemplateChanges: [],
    warnings: [],
    bucket: 'clean',
  };
}

interface Doc {
  metadata: { id: string; name: string; version: number };
  content: { sections: Array<Record<string, unknown>> };
}

function fakeDocuments(doc: Doc, o: { conflicts?: number; tamper?: boolean } = {}) {
  let conflicts = o.conflicts ?? 0;
  const updates: unknown[] = [];
  const documents: NonNullable<SyncApprovalsDeps['documents']> = {
    getDocumentFull: async () => ({ metadata: structuredClone(doc.metadata), content: structuredClone(doc.content), contentRaw: '' }) as never,
    updateContent: async (_id, body) => {
      updates.push(body);
      if (conflicts > 0) {
        conflicts--;
        doc.metadata.version++; // someone else saved
        throw new DocumentApiError(409, 'PATCH /documents/nb-1', '{"error":{"message":"version conflict"}}');
      }
      doc.content = structuredClone(body.content as Doc['content']);
      if (o.tamper) (doc.content.sections[1] as { markdown: string }).markdown += '\nchanged by someone';
      doc.metadata.version++;
      return { id: NB, version: doc.metadata.version };
    },
  };
  return { documents, updates };
}

describe('runSyncApprovals', () => {
  let outDir: string;
  let doc: Doc;
  const sheet = new Map<string, Record<string, string>>([
    [A, { decision: 'Ready To Publish', reviewer: 'Alex', publish_override: '' }],
    [B, { decision: 'Needs Review', reviewer: '', publish_override: '' }],
  ]);
  const readSheet = async () => sheet;
  const base = { baseUrl: 'https://nic55601.apps.dynatrace.com', token: 't', trackerPath: 'x.xlsx', force: false, now: new Date('2026-11-24T09:00:00Z') };

  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'sync-approvals-'));
    mkdirSync(join(outDir, 'migration', 'detector-review'), { recursive: true });
    writeFileSync(
      join(outDir, 'migration', 'detector-review', 'manifest.json'),
      JSON.stringify({ batches: [{ batch: 'batch-01', notebookId: NB, detectors: [{ objectId: A, title: 'A' }, { objectId: B, title: 'B' }] }] }),
    );
    const content = buildDetectorNotebook('batch-01', [item(A, 'A'), item(B, 'B')]);
    doc = { metadata: { id: NB, name: '[MIGRATION REVIEW] AWS alerts — batch-01', version: 5 }, content: content as unknown as Doc['content'] };
  });

  const card = (id: string) => (doc.content.sections.find((s) => s.id === `review-${id}`) as { markdown: string }).markdown;

  it('prepare writes nothing to the tenant', async () => {
    const { documents, updates } = fakeDocuments(doc);
    const run = await runSyncApprovals({ ...base, outDir, apply: false }, { documents, readSheet });
    assert.equal(updates.length, 0);
    assert.equal(run.batches[0]!.written, 2);
    assert.ok(existsSync(run.reportPath));
    assert.ok(readdirSync(join(outDir, 'migration', 'approval-sync', 'prepare')).length === 1);
  });

  it('apply writes once and the re-read check passes', async () => {
    const { documents, updates } = fakeDocuments(doc);
    const run = await runSyncApprovals({ ...base, outDir, apply: true, allowEnv: 'nic55601' }, { documents, readSheet });
    assert.equal(updates.length, 1);
    assert.equal((updates[0] as { version: number }).version, 5);
    assert.equal(run.batches[0]!.error, undefined);
    assert.equal(run.batches[0]!.written, 2);
    assert.equal(parseReviewCard(card(A)).status, 'Ready To Publish');
    assert.equal(parseSyncLine(card(A))?.decision, 'Ready To Publish');
    assert.equal(parseSyncLine(card(B))?.decision, 'Needs Review');
    const header = (doc.content.sections[0] as { markdown: string }).markdown;
    assert.match(header, /_Approvals synced from the tracker: 2026-11-24_/);
    assert.ok(readdirSync(join(outDir, 'migration', 'approval-sync', 'pre')).some((f) => f === `${NB}.v5.json`));
  });

  it('a hand-edited card is listed and left', async () => {
    const s = doc.content.sections.find((x) => x.id === `review-${B}`) as { markdown: string };
    s.markdown = s.markdown.replace('**Status:** Needs Review', '**Status:** Ready To Publish');
    const { documents } = fakeDocuments(doc);
    const run = await runSyncApprovals({ ...base, outDir, apply: true, allowEnv: 'nic55601' }, { documents, readSheet });
    assert.deepEqual(run.batches[0]!.handEdited.map((h) => [h.objectId, h.cardStatus, h.sheetDecision]), [[B, 'Ready To Publish', 'Needs Review']]);
    assert.equal(parseSyncLine(card(B)), undefined);
    assert.equal(parseReviewCard(card(B)).status, 'Ready To Publish');
  });

  it('a 409 is retried after a re-read', async () => {
    const { documents, updates } = fakeDocuments(doc, { conflicts: 1 });
    const run = await runSyncApprovals({ ...base, outDir, apply: true, allowEnv: 'nic55601' }, { documents, readSheet });
    assert.equal(updates.length, 2);
    assert.equal((updates[1] as { version: number }).version, 6);
    assert.equal(run.batches[0]!.written, 2);
    assert.equal(run.batches[0]!.error, undefined);
  });

  it('a re-read showing another section changed is an error', async () => {
    const { documents } = fakeDocuments(doc, { tamper: true });
    const run = await runSyncApprovals({ ...base, outDir, apply: true, allowEnv: 'nic55601' }, { documents, readSheet });
    assert.match(run.batches[0]!.error ?? '', /re-read/);
  });

  it('--force without --ids throws', async () => {
    const { documents } = fakeDocuments(doc);
    await assert.rejects(runSyncApprovals({ ...base, outDir, apply: false, force: true }, { documents, readSheet }), /--force needs --ids/);
  });

  it('--ids limits the sync to the named alerts', async () => {
    const { documents } = fakeDocuments(doc);
    const run = await runSyncApprovals({ ...base, outDir, apply: true, allowEnv: 'nic55601', ids: [A] }, { documents, readSheet });
    assert.equal(run.batches[0]!.written, 1);
    assert.equal(parseSyncLine(card(B)), undefined);
  });
});
