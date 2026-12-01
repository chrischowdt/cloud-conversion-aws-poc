/**
 * migrate-merge-drift — reconcile review copies whose ORIGINAL was edited
 * while it sat in review, so `migrate-promote` can cut them over without
 * `--force`.
 *
 * The drift guard exists so a cutover never silently discards the owner's work.
 * The two ways past it are both lossy: `--force` throws away the owner's edits,
 * re-staging throws away the reviewer's. This merges them — in practice they
 * touch different things (the reviewer rewrites queries, the owner adjusts
 * layout and visualisations), so both survive.
 *
 * For each drifted dashboard it merges (downloaded original it was staged from,
 * the review copy as it is NOW, the live original) and writes the result INTO
 * THE REVIEW COPY, because that is what `migrate-promote` publishes: it reads the
 * copy live whenever the row has a `review_copy_id`. (This command used to write
 * `migration/reviewed/<id>.json` and merge against that pulled snapshot; promote
 * ignores the pull when a copy exists, so a merge + promote would have passed the
 * drift guard and published the copy WITHOUT the owner's edits. Found 2026-12-01
 * before it was ever run that way.) A row with no copy falls back to the pull.
 *
 * Then `based_on_version` moves to the live version merged against, and the
 * download is replaced by that live original, so the next drift check and the
 * next merge both start from what was actually merged. Every write is preceded
 * by a snapshot under `migration/pre-merge/`.
 *
 * Refused, nothing written: a row whose download is not the version the copy
 * was staged from (no true base), and a row with a CONFLICT — both sides changed
 * the same non-presentation leaf, typically a query the owner edited and the
 * migration rewrote. Those are listed for a person. Presentation conflicts
 * (colours, layout, chart settings) take the owner's side and are listed too.
 *
 * Notebooks are skipped: they are published as new notebooks, with their own
 * authored-content drift guard (publish-notebook.ts), and restaged instead.
 *
 * Default is a DRY RUN; `--apply` writes.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { DocumentClient, DocumentApiError } from '../dynatrace/document.ts';
import { findOriginal } from '../lib/migrate-support.ts';
import { planDriftMerge } from '../lib/drift-merge.ts';
import { lintAsset, summarize } from '../lib/output-lint.ts';
import { readRows, upsertRows, type AssetType, type TrackerRow } from '../lib/tracker-xlsx.ts';

export interface MigrateMergeDriftArgs {
  outDir: string;
  baseUrl: string;
  token: string;
  trackerPath?: string;
  ids?: string[];
  apply?: boolean;
}

const DONE = new Set(['promoted', 'verified', 'published-new']);
const J = (v: unknown) => JSON.stringify(v);
const parsed = (c: unknown): unknown => (typeof c === 'string' ? JSON.parse(c) : c);
const errText = (e: unknown) => (e instanceof DocumentApiError ? `HTTP ${e.status}` : (e as Error).message);

export async function runMigrateMergeDrift(args: MigrateMergeDriftArgs): Promise<void> {
  const base = args.outDir;
  const trackerPath = args.trackerPath ?? join(base, 'migration-tracker.xlsx');
  const reviewedDir = join(base, 'migration', 'reviewed');
  const preMergeDir = join(base, 'migration', 'pre-merge');
  const rows = await readRows(trackerPath);
  const idFilter = args.ids?.length ? new Set(args.ids) : null;

  const candidates = [...rows.entries()]
    .filter(([id, r]) => (!idFilter || idFilter.has(id)) && !DONE.has(String(r['status'] ?? '')))
    .map(([id, r]) => ({
      id,
      name: String(r['name'] ?? id),
      type: ((r['asset_type'] as AssetType) ?? 'dashboard') as AssetType,
      basedOn: r['based_on_version'] ? Number(r['based_on_version']) : undefined,
      copyId: String(r['review_copy_id'] ?? '').trim() || undefined,
    }))
    .filter((c) => c.copyId || existsSync(join(reviewedDir, `${c.id}.json`)));

  if (!candidates.length) {
    console.log('No review copies to merge (need a review_copy_id, or a pulled copy in migration/reviewed/).');
    return;
  }

  const client = new DocumentClient({ baseUrl: args.baseUrl, token: args.token });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const updates: TrackerRow[] = [];
  let merged = 0, noDrift = 0, held = 0;

  for (const c of candidates) {
    if (c.type === 'notebook') {
      if (idFilter) console.log(`  - ${c.name}: a notebook — published as a new notebook, restage it instead`);
      continue;
    }
    let live;
    try {
      live = await client.getDocumentFull(c.id, true);
    } catch (e) {
      console.log(`  ! ${c.name}: the original is not readable (${errText(e)})`);
      held++;
      continue;
    }
    if (c.basedOn !== undefined && live.metadata.version === c.basedOn) { noDrift++; continue; }

    const op = await findOriginal(base, c.type, c.id);
    if (!op) {
      console.log(`  ! ${c.name}: the downloaded original isn't on disk — no base to merge against`);
      held++;
      continue;
    }
    const download = JSON.parse(await readFile(op, 'utf8')) as { metadata?: { version?: number }; content?: unknown; contentType?: string };

    let ours: unknown;
    let copyVersion: number | undefined;
    let copyName = '';
    const revPath = join(reviewedDir, `${c.id}.json`);
    if (c.copyId) {
      try {
        const copy = await client.getDocumentFull(c.copyId, true);
        ours = parsed(copy.content);
        copyVersion = copy.metadata.version;
        copyName = copy.metadata.name;
      } catch (e) {
        console.log(`  ! ${c.name}: the review copy ${c.copyId} is not readable (${errText(e)})`);
        held++;
        continue;
      }
    } else {
      ours = (JSON.parse(await readFile(revPath, 'utf8')) as { content?: unknown }).content;
    }

    const plan = planDriftMerge({
      basedOn: c.basedOn,
      stagedVersion: download.metadata?.version,
      liveVersion: live.metadata.version,
      base: parsed(download.content),
      ours,
      theirs: parsed(live.content),
    });
    const label = `${c.name.slice(0, 48).padEnd(50)} v${c.basedOn ?? '?'} -> v${live.metadata.version}`;
    if (plan.kind === 'no-drift') { noDrift++; continue; }
    if (plan.kind === 'no-base') {
      console.log(`  ! ${label}  HELD: ${plan.reason}`);
      held++;
      continue;
    }
    if (plan.kind === 'conflicts') {
      console.log(`  ! ${label}  HELD: the owner and the migration changed the same thing (${plan.report.conflicts.length}); nothing written`);
      for (const p of plan.report.conflicts) console.log(`      conflict: ${p}`);
      held++;
      continue;
    }

    const r = plan.report;
    const lint = summarize(lintAsset(plan.merged));
    console.log(
      `  ${args.apply ? '✓' : '·'} ${label}  owner changes taken ${r.ownerChangesTaken.length}, added ${r.ownerAdditions.length}` +
        `${r.conflictsOwnerWon.length ? `, presentation conflicts won by the owner ${r.conflictsOwnerWon.length}` : ''}` +
        `${lint.blocking ? `, ${lint.blocking} blocking lint finding(s) — promote will hold it` : ''}`
    );
    for (const p of r.conflictsOwnerWon) console.log(`      owner's presentation kept: ${p}`);
    merged++;
    if (!args.apply) continue;

    await mkdir(preMergeDir, { recursive: true });
    await writeFile(
      join(preMergeDir, `${c.id}.${stamp}.json`),
      JSON.stringify({ copyId: c.copyId, copyVersion, copy: ours, download, originalVersion: live.metadata.version }, null, 2)
    );
    if (c.copyId) {
      try {
        await client.updateContent(c.copyId, { name: copyName, type: c.type, content: plan.merged, version: copyVersion, adminAccess: true });
        const after = await client.getDocumentFull(c.copyId, true);
        if (J(parsed(after.content)) !== J(plan.merged)) throw new Error('the copy read back differs from the merge');
      } catch (e) {
        console.log(`      ! writing the review copy failed (${errText(e)}); row left as it was`);
        merged--;
        held++;
        continue;
      }
    } else {
      await writeFile(revPath, JSON.stringify({ content: plan.merged }, null, 2));
    }
    // The live original is now the base: the next drift check and merge start from it.
    await writeFile(op, JSON.stringify({ metadata: live.metadata, content: live.contentRaw, contentType: download.contentType ?? 'application/json' }, null, 2));
    updates.push({ asset_id: c.id, asset_type: c.type, name: c.name, based_on_version: live.metadata.version });
  }

  if (args.apply && updates.length) await upsertRows(trackerPath, updates);
  console.log('');
  console.log(
    args.apply
      ? `Merged ${merged} drifted copy(ies) and re-based them to the live original; ${held} held; ${noDrift} had no drift. Then \`cct migrate-promote --apply --ids …\`.`
      : `${merged} drifted copy(ies) would be merged; ${held} held; ${noDrift} have no drift. No writes made — re-run with --apply.`
  );
}
