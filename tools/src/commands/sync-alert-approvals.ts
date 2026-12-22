/**
 * sync-alert-approvals — copy each alert's decision on the `alerts` sheet into
 * its review card, so the release app (apps/alert-release), which can't read
 * the workbook, sees the same approvals. Run it before a release day.
 *
 * Per card (`planCardSync`): the Status line gets the sheet's decision and a
 * sync line records it, with the override, the owner-change sign-off time and a
 * hash of the tile's query. A card a person edited by hand is left and listed.
 * Only `review-*` cards and the batch header change; every other section is
 * proven byte-identical by a re-read.
 *
 * PREPARE (default) writes a report and the planned notebooks under
 * migration/approval-sync/prepare/<stamp>/, no tenant write. --apply
 * --allow-env <env> writes each notebook locked to the version just read
 * (a 409 means re-read, re-plan, retry; 3 attempts), after a snapshot in
 * migration/approval-sync/pre/.
 *
 * Scopes: document:documents:read + write + admin.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { planCardSync, queryHash, withHeaderSyncedAt, type CardSyncPlan } from '../lib/approval-sync.ts';
import { findApprovedTile, assertAllowedEnv } from '../lib/detector-publish.ts';
import { parseReviewQuery } from '../lib/detector-notebook-read.ts';
import { ALERTS_SHEET, readRows } from '../lib/tracker-xlsx.ts';
import { DocumentApiError, DocumentClient } from '../dynatrace/document.ts';

export interface SyncApprovalsArgs {
  outDir: string;
  baseUrl: string;
  token: string;
  trackerPath: string;
  batches?: string[];
  ids?: string[];
  force: boolean;
  apply: boolean;
  allowEnv?: string;
  now?: Date;
}

export interface SyncApprovalsDeps {
  documents?: Pick<DocumentClient, 'getDocumentFull' | 'updateContent'>;
  readSheet?: (path: string) => Promise<Map<string, Record<string, string>>>;
}

export interface BatchSyncResult {
  batch: string;
  notebookId: string;
  written: number;
  unchanged: number;
  handEdited: Array<{ objectId: string; title: string; cardStatus: string; sheetDecision: string }>;
  invalid: Array<{ objectId: string; reason: string }>;
  notes: string[];
  error?: string;
}

interface ManifestBatch {
  batch: string;
  notebookId?: string;
  detectors: Array<{ objectId: string; title: string }>;
}

type Section = { id?: string; type?: string; markdown?: string; state?: { input?: { value?: string } } };
type Content = { sections: Section[] } & Record<string, unknown>;

const ATTEMPTS = 3;

function contentOf(raw: unknown): Content {
  const c = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return c as Content;
}

/** Plan one notebook: the next content, which section ids change, and the per-card results. */
async function planNotebook(
  content: Content,
  b: ManifestBatch,
  sheet: Map<string, Record<string, string>>,
  args: SyncApprovalsArgs,
  now: Date,
): Promise<{ next: Content; touched: Set<string>; result: Omit<BatchSyncResult, 'batch' | 'notebookId'> }> {
  const result: Omit<BatchSyncResult, 'batch' | 'notebookId'> = { written: 0, unchanged: 0, handEdited: [], invalid: [], notes: [] };
  const next: Content = structuredClone(content);
  const touched = new Set<string>();
  const ctxBase = { date: now.toISOString().slice(0, 10), nowIso: now.toISOString(), force: args.force };
  const only = args.ids ? new Set(args.ids) : undefined;

  for (const d of b.detectors) {
    if (only && !only.has(d.objectId)) continue;
    const idx = next.sections.findIndex((s) => s.id === `review-${d.objectId}`);
    if (idx < 0 || typeof next.sections[idx]!.markdown !== 'string') {
      result.invalid.push({ objectId: d.objectId, reason: 'no review card in the notebook' });
      continue;
    }
    const tile = findApprovedTile(next.sections, d.objectId);
    if ('error' in tile) result.notes.push(`${d.title}: ${tile.error}; the approval is stamped against an empty query.`);
    const hash = await queryHash('error' in tile ? '' : parseReviewQuery(tile.value).query);
    const row = sheet.get(d.objectId);
    const plan: CardSyncPlan = planCardSync(next.sections[idx]!.markdown!, row && { decision: row['decision'], override: row['publish_override'], reviewer: row['reviewer'], notes: row['notes'] }, {
      ...ctxBase,
      queryHash: hash,
      force: args.force && (only?.has(d.objectId) ?? false),
    });
    if (plan.action === 'write') {
      next.sections[idx] = { ...next.sections[idx]!, markdown: plan.markdown };
      touched.add(next.sections[idx]!.id!);
      result.written++;
      result.notes.push(...plan.notes.map((n) => `${d.title}: ${n}`));
    } else if (plan.action === 'unchanged') {
      result.unchanged++;
    } else if (plan.action === 'hand-edited') {
      result.handEdited.push({ objectId: d.objectId, title: d.title, cardStatus: plan.cardStatus, sheetDecision: (row?.['decision'] ?? '').trim() || '(blank)' });
    } else {
      result.invalid.push({ objectId: d.objectId, reason: plan.reason });
    }
  }

  if (args.apply) {
    const hIdx = next.sections.findIndex((s) => typeof s.id === 'string' && s.id.startsWith('hdr-') && typeof s.markdown === 'string');
    if (hIdx >= 0) {
      next.sections[hIdx] = { ...next.sections[hIdx]!, markdown: withHeaderSyncedAt(next.sections[hIdx]!.markdown!, ctxBase.date) };
      touched.add(next.sections[hIdx]!.id!);
    }
  }
  return { next, touched, result };
}

/** True when the re-read holds exactly the planned sections and every other one unchanged. */
function rereadMatches(before: Content, planned: Content, back: Content, touched: Set<string>): boolean {
  if (back.sections.length !== before.sections.length) return false;
  const byId = (c: Content, id?: string) => JSON.stringify(c.sections.find((s) => s.id === id));
  return before.sections.every((s) => (touched.has(s.id!) ? byId(back, s.id) === byId(planned, s.id) : byId(back, s.id) === JSON.stringify(s)));
}

function stampOf(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function renderReport(results: BatchSyncResult[], args: SyncApprovalsArgs, now: Date): string {
  const lines = [
    `# Approval sync — ${args.apply ? 'APPLY' : 'PREPARE (nothing written)'}`,
    '',
    `${now.toISOString()} · tracker \`${args.trackerPath}\``,
    '',
    '| batch | written | unchanged | hand-edited | invalid | error |',
    '|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.batch} | ${r.written} | ${r.unchanged} | ${r.handEdited.length} | ${r.invalid.length} | ${r.error ?? ''} |`),
  ];
  const hand = results.flatMap((r) => r.handEdited.map((h) => ({ ...h, batch: r.batch })));
  if (hand.length) {
    lines.push('', '## Cards edited by hand (left alone)', '', 'Settle each in the sheet, then re-run with `--ids <id> --force` to overwrite the card.', '');
    lines.push('| batch | alert | card says | sheet says | id |', '|---|---|---|---|---|');
    for (const h of hand) lines.push(`| ${h.batch} | ${h.title} | ${h.cardStatus} | ${h.sheetDecision} | \`${h.objectId}\` |`);
  }
  const invalid = results.flatMap((r) => r.invalid.map((i) => ({ ...i, batch: r.batch })));
  if (invalid.length) {
    lines.push('', '## Not written', '', '| batch | id | why |', '|---|---|---|');
    for (const i of invalid) lines.push(`| ${i.batch} | \`${i.objectId}\` | ${i.reason} |`);
  }
  const notes = results.flatMap((r) => r.notes.map((n) => `- ${r.batch}: ${n}`));
  if (notes.length) lines.push('', '## Notes', '', ...notes);
  return `${lines.join('\n')}\n`;
}

export async function runSyncApprovals(args: SyncApprovalsArgs, deps: SyncApprovalsDeps = {}): Promise<{ batches: BatchSyncResult[]; reportPath: string }> {
  if (args.force && !args.ids?.length) throw new Error('sync-alert-approvals: --force needs --ids, naming the cards to overwrite.');
  assertAllowedEnv(args.baseUrl, args.allowEnv, args.apply);
  const now = args.now ?? new Date();
  const documents = deps.documents ?? new DocumentClient({ baseUrl: args.baseUrl, token: args.token });
  const sheet = await (deps.readSheet ?? ((p: string) => readRows(p, ALERTS_SHEET)))(args.trackerPath);
  const manifest = JSON.parse(await readFile(join(args.outDir, 'migration', 'detector-review', 'manifest.json'), 'utf8')) as { batches: ManifestBatch[] };
  const wanted = args.batches?.length ? new Set(args.batches) : undefined;
  const batches = manifest.batches.filter((b) => b.notebookId && (!wanted || wanted.has(b.batch)));

  const root = join(args.outDir, 'migration', 'approval-sync');
  const runDir = join(root, args.apply ? 'apply' : 'prepare', stampOf(now));
  await mkdir(runDir, { recursive: true });
  const results: BatchSyncResult[] = [];

  for (const b of batches) {
    const notebookId = b.notebookId!;
    let res: BatchSyncResult = { batch: b.batch, notebookId, written: 0, unchanged: 0, handEdited: [], invalid: [], notes: [] };
    try {
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const live = await documents.getDocumentFull(notebookId, true);
        const before = contentOf(live.content);
        const planned = await planNotebook(before, b, sheet, args, now);
        res = { batch: b.batch, notebookId, ...planned.result };
        const changes = planned.result.written > 0;
        if (!args.apply) {
          await writeFile(join(runDir, `${b.batch}.next.json`), JSON.stringify({ name: live.metadata.name, type: 'notebook', content: planned.next }, null, 2));
          break;
        }
        if (!changes) break;
        const version = Number(live.metadata.version);
        await mkdir(join(root, 'pre'), { recursive: true });
        await writeFile(join(root, 'pre', `${notebookId}.v${version}.json`), JSON.stringify(live, null, 2));
        try {
          await documents.updateContent(notebookId, { name: live.metadata.name, type: 'notebook', content: planned.next, version, adminAccess: true });
        } catch (e) {
          if (e instanceof DocumentApiError && e.status === 409 && attempt < ATTEMPTS) {
            res.notes.push(`version conflict on attempt ${attempt} (someone saved the notebook); re-read and re-planned.`);
            continue;
          }
          throw e;
        }
        const back = contentOf((await documents.getDocumentFull(notebookId, true)).content);
        if (!rereadMatches(before, planned.next, back, planned.touched)) {
          res.error = 'the re-read after writing does not match: a section outside the synced cards changed, or a card did not land. Check the notebook.';
        }
        break;
      }
    } catch (e) {
      res.error = e instanceof DocumentApiError ? `HTTP ${e.status}: ${e.body.slice(0, 160)}` : (e as Error).message;
    }
    results.push(res);
    const mark = res.error ? '!' : args.apply ? '✓' : '·';
    console.log(
      `  ${mark} ${b.batch}: ${args.apply ? 'wrote' : 'would write'} ${res.written}, unchanged ${res.unchanged}, ` +
        `hand-edited ${res.handEdited.length}, invalid ${res.invalid.length}${res.error ? ` — ${res.error}` : ''}`,
    );
  }

  const reportPath = join(runDir, 'report.md');
  await writeFile(reportPath, renderReport(results, args, now));
  console.log(`\nReport: ${reportPath}`);
  return { batches: results, reportPath };
}
