import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { rm, mkdtemp } from 'node:fs/promises';

import ExcelJS from 'exceljs';
import { ALERTS_SHEET, MIGRATION_SHEET, TOOL_COLUMNS, HUMAN_COLUMNS, sheetForAssetType, upsertRows, readDecisions, cellStr, isReadyToPublish, isPublished, PUBLISHED, pruneRowsNotInScope, pruneReviewCopyRows, readRows, type TrackerRow, snapshotTracker, dailySnapshot } from './tracker-xlsx.ts';

let dir: string;
let path: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tracker-test-'));
  path = join(dir, 'tracker.xlsx');
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const row = (id: string, over: Partial<TrackerRow> = {}): TrackerRow => ({
  asset_id: id,
  asset_type: 'dashboard',
  name: `Dash ${id}`,
  status: 'candidate',
  confidence: 'medium',
  lane: 'review',
  ...over,
});

describe('tracker-xlsx round-trip', () => {
  it('creates the file and appends rows', async () => {
    const r = await upsertRows(path, [row('a'), row('b')]);
    assert.equal(r.added, 2);
    assert.equal(r.updated, 0);
  });

  it('preserves human columns across a tool upsert, and updates tool columns', async () => {
    // Simulate a reviewer editing decision/reviewer/notes on asset "a".
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    const ws = wb.getWorksheet('migration')!;
    const header = new Map<string, number>();
    ws.getRow(1).eachCell((c, col) => header.set(cellStr(c.value), col));
    // find asset "a" row
    let aRow = -1;
    ws.eachRow((rw, n) => {
      if (n > 1 && cellStr(rw.getCell(header.get('asset_id')!).value) === 'a') aRow = n;
    });
    assert.ok(aRow > 1);
    ws.getRow(aRow).getCell(header.get('decision')!).value = 'In Progress';
    ws.getRow(aRow).getCell(header.get('reviewer')!).value = 'chris';
    ws.getRow(aRow).getCell(header.get('notes')!).value = 'looks good';
    await wb.xlsx.writeFile(path);

    // Tool re-upserts asset "a" (new status) and adds "c". No decision passed,
    // so the human's decision must survive untouched.
    const res = await upsertRows(path, [row('a', { status: 'promoted' }), row('c')]);
    assert.equal(res.updated, 1); // a
    assert.equal(res.added, 1); // c

    // Human columns survived; tool column changed.
    const decisions = await readDecisions(path);
    assert.equal(decisions.get('a')?.decision, 'in progress'); // readDecisions lowercases
    assert.equal(decisions.get('a')?.reviewer, 'chris');
    assert.equal(decisions.get('a')?.notes, 'looks good');

    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.readFile(path);
    const ws2 = wb2.getWorksheet('migration')!;
    const h2 = new Map<string, number>();
    ws2.getRow(1).eachCell((c, col) => h2.set(cellStr(c.value), col));
    let statusA = '';
    ws2.eachRow((rw, n) => {
      if (n > 1 && cellStr(rw.getCell(h2.get('asset_id')!).value) === 'a') {
        statusA = cellStr(rw.getCell(h2.get('status')!).value);
      }
    });
    assert.equal(statusA, 'promoted');
  });

  it('readDecisions returns empty for a missing file', async () => {
    const d = await readDecisions(join(dir, 'nope.xlsx'));
    assert.equal(d.size, 0);
  });

  it('lets the automation stamp decision=Published (the one human col it may write)', async () => {
    // asset "c" starts with a human "Ready To Publish" decision.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path);
    const ws = wb.getWorksheet('migration')!;
    const header = new Map<string, number>();
    ws.getRow(1).eachCell((c, col) => header.set(cellStr(c.value), col));
    let cRow = -1;
    ws.eachRow((rw, n) => {
      if (n > 1 && cellStr(rw.getCell(header.get('asset_id')!).value) === 'c') cRow = n;
    });
    ws.getRow(cRow).getCell(header.get('decision')!).value = 'Ready To Publish';
    await wb.xlsx.writeFile(path);

    await upsertRows(path, [row('c', { status: 'promoted', decision: PUBLISHED })]);
    const decisions = await readDecisions(path);
    assert.equal(decisions.get('c')?.decision, 'published'); // lowercased on read
  });
});

describe('decision helpers', () => {
  it('isReadyToPublish is case/space tolerant', () => {
    assert.ok(isReadyToPublish('Ready To Publish'));
    assert.ok(isReadyToPublish('  ready to publish '));
    assert.ok(!isReadyToPublish('Published'));
    assert.ok(!isReadyToPublish('approve'));
    assert.ok(!isReadyToPublish(undefined));
  });
  it('isPublished is case tolerant', () => {
    assert.ok(isPublished('Published'));
    assert.ok(isPublished('published'));
    assert.ok(!isPublished('Ready To Publish'));
  });
});

describe('pruneRowsNotInScope — narrowing scope must not destroy work', () => {
  it('removes untouched candidate rows that fell out of scope', async () => {
    const p = join(dir, 'scope.xlsx');
    await upsertRows(p, [row('keep-1'), row('drop-1'), row('drop-2')]);
    const r = await pruneRowsNotInScope(p, new Set(['keep-1']));
    assert.equal(r.removed, 2);
    const left = await readRows(p);
    assert.deepEqual([...left.keys()].sort(), ['keep-1']);
  });

  it('NEVER removes a row carrying human input, even out of scope', async () => {
    const p = join(dir, 'scope-human.xlsx');
    await upsertRows(p, [row('a'), row('b')]);
    // simulate a reviewer claiming row b
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet('migration')!;
    const hdr = new Map<string, number>();
    ws.getRow(1).eachCell((c, i) => hdr.set(cellStr(c.value), i));
    ws.getRow(3).getCell(hdr.get('reviewer')!).value = 'Alex';
    await wb.xlsx.writeFile(p);

    const r = await pruneRowsNotInScope(p, new Set<string>()); // nothing in scope
    assert.equal(r.keptHuman, 1);
    assert.equal(r.removed, 1);
    const left = await readRows(p);
    assert.ok(left.has('b'), 'the reviewed row must survive a scope change');
  });

  it('NEVER removes a row with work in flight', async () => {
    const p = join(dir, 'scope-inflight.xlsx');
    await upsertRows(p, [row('staged-1', { status: 'staged' }), row('verified-1', { status: 'verified' }), row('cand-1')]);
    const r = await pruneRowsNotInScope(p, new Set<string>());
    assert.equal(r.keptInFlight, 2);
    assert.equal(r.removed, 1);
    const left = await readRows(p);
    assert.deepEqual([...left.keys()].sort(), ['staged-1', 'verified-1']);
  });
});

describe('pruneReviewCopyRows', () => {
  it('removes our own review copies but keeps any a human annotated', async () => {
    const p = join(dir, 'copies.xlsx');
    await upsertRows(p, [
      row('orig-1'),
      row('copy-1', { name: '[MIGRATION REVIEW] Dash A' }),
      row('copy-2', { name: '[MIGRATION REVIEW] Dash B' }),
    ]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet('migration')!;
    const hdr = new Map<string, number>();
    ws.getRow(1).eachCell((c, i) => hdr.set(cellStr(c.value), i));
    ws.getRow(4).getCell(hdr.get('notes')!).value = 'checked this one';
    await wb.xlsx.writeFile(p);

    const r = await pruneReviewCopyRows(p, '[MIGRATION REVIEW] ');
    assert.equal(r.removed, 1);
    assert.equal(r.keptWithHumanInput.length, 1);
    const left = await readRows(p);
    assert.ok(left.has('orig-1'));
    assert.ok(left.has('copy-2'), 'annotated copy is kept and reported');
  });
});

describe('asset_url', () => {
  it('is written as a plain URL so Excel auto-links it', async () => {
    const p = join(dir, 'asseturl.xlsx');
    const url = 'https://nic55601.apps.dynatrace.com/ui/apps/dynatrace.dashboards/dashboard/abc';
    await upsertRows(p, [row('abc', { asset_url: url })]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet('migration')!;
    const hdr = new Map<string, number>();
    ws.getRow(1).eachCell((c, i) => hdr.set(cellStr(c.value), i));
    const cell = ws.getRow(2).getCell(hdr.get('asset_url')!).value;
    assert.equal(typeof cell, 'string', 'plain string, not a hyperlink object');
    assert.equal(cell, url);
  });

  it('survives a refresh round-trip alongside human columns', async () => {
    const p = join(dir, 'asseturl2.xlsx');
    await upsertRows(p, [row('x', { asset_url: 'https://t/ui/apps/d/x' })]);
    await upsertRows(p, [row('x', { asset_url: 'https://t/ui/apps/d/x', status: 'staged' })]);
    const back = await readRows(p);
    assert.equal(back.get('x')!['asset_url'], 'https://t/ui/apps/d/x');
    assert.equal(back.get('x')!['status'], 'staged');
  });
});

describe('owner_email', () => {
  it('is stored alongside the raw owner id, not instead of it', async () => {
    const p = join(dir, 'owner.xlsx');
    await upsertRows(p, [row('a', { owner: 'uuid-1', owner_email: 'someone@united.com' })]);
    const back = await readRows(p);
    assert.equal(back.get('a')!['owner'], 'uuid-1', 'raw id stays for traceability');
    assert.equal(back.get('a')!['owner_email'], 'someone@united.com');
  });

  it('leaves owner_email empty when the user is unknown, keeping the id', async () => {
    const p = join(dir, 'owner2.xlsx');
    await upsertRows(p, [row('b', { owner: 'uuid-unknown' })]);
    const back = await readRows(p);
    assert.equal(back.get('b')!['owner'], 'uuid-unknown');
    assert.ok(!back.get('b')!['owner_email']);
  });
});

describe('status re-evaluation (blocked <-> candidate only)', () => {
  it('leaves status untouched when the refresh omits it — how in-flight rows are protected', async () => {
    // migrate-refresh decides WHETHER to send a status: only for new rows, or
    // when an existing row is still blocked/candidate. For anything in flight it
    // sends nothing, and upsertRows must then leave the cell alone — that is
    // what keeps real workflow progress from being rewound.
    const p = join(dir, 'restatus.xlsx');
    await upsertRows(p, [row('in-flight', { status: 'staged' }), row('was-blocked', { status: 'blocked' })]);
    await upsertRows(p, [
      { asset_id: 'in-flight', asset_type: 'dashboard', name: 'Dash in-flight' }, // no status sent
      { asset_id: 'was-blocked', asset_type: 'dashboard', name: 'Dash was-blocked', status: 'candidate' },
    ]);
    const back = await readRows(p);
    assert.equal(back.get('in-flight')!['status'], 'staged', 'in-flight work must not be rewound');
    assert.equal(back.get('was-blocked')!['status'], 'candidate', 'a no-longer-blocked row becomes stageable again');
  });
});

describe('snapshotTracker', () => {
  it('copies the file before the first write, once per run', async () => {
    // Every mutating helper rewrites the whole workbook, and the tracker lives
    // in a synced folder reviewers also have open. Without a copy on disk a bad
    // run is unrecoverable. A refresh writes several times; we want ONE snapshot
    // of the pre-run state, not one per write.
    const p = join(dir, 'snap.xlsx');
    await upsertRows(p, [row('a', { status: 'candidate' })]);
    await upsertRows(p, [row('a', { status: 'staged' })]);
    await upsertRows(p, [row('a', { status: 'verified' })]);
    const backups = (await readdir(dir)).filter((f) => f.startsWith('snap.autobackup-'));
    assert.equal(backups.length, 1, `expected one snapshot, got: ${backups.join(', ')}`);
  });

  it('does not invent a backup for a file that does not exist', () => {
    assert.equal(snapshotTracker(join(dir, 'absent.xlsx')), undefined);
  });
});

describe('one workbook, two sheets', () => {
  // Dashboards/notebooks live on `migration`, detectors on `alerts`. The team
  // moved the alert rows into the shared workbook, so a write to the wrong
  // sheet now lands in a file five people have open.
  it('routes each asset type to its sheet', () => {
    assert.equal(sheetForAssetType('dashboard'), MIGRATION_SHEET);
    assert.equal(sheetForAssetType('notebook'), MIGRATION_SHEET);
    assert.equal(sheetForAssetType('anomaly-detector'), ALERTS_SHEET);
  });

  it('keeps the two sheets independent in one file', async () => {
    const p = join(dir, 'two-sheets.xlsx');
    await upsertRows(p, [row('D-1'), row('N-1', { asset_type: 'notebook' })], MIGRATION_SHEET);
    await upsertRows(p, [row('A-1', { asset_type: 'anomaly-detector' })], ALERTS_SHEET);

    const assets = await readRows(p, MIGRATION_SHEET);
    const alerts = await readRows(p, ALERTS_SHEET);
    assert.deepEqual([...assets.keys()].sort(), ['D-1', 'N-1']);
    assert.deepEqual([...alerts.keys()], ['A-1']);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    assert.deepEqual(wb.worksheets.map((w) => w.name).sort(), ['alerts', 'how-to', 'migration']);
  });

  it('refuses to write detector rows onto the migration sheet', async () => {
    const p = join(dir, 'guard-a.xlsx');
    await assert.rejects(
      () => upsertRows(p, [row('A-2', { asset_type: 'anomaly-detector' })], MIGRATION_SHEET),
      /refusing to write 1 anomaly-detector row\(s\) to sheet "migration"/
    );
  });

  it('refuses to write dashboard rows onto the alerts sheet', async () => {
    const p = join(dir, 'guard-b.xlsx');
    await assert.rejects(() => upsertRows(p, [row('D-2')], ALERTS_SHEET), /they belong on "migration"/);
  });

  it('rejects the whole batch if any row is misplaced — no partial write', async () => {
    const p = join(dir, 'guard-c.xlsx');
    await upsertRows(p, [row('A-3', { asset_type: 'anomaly-detector' })], ALERTS_SHEET);
    await assert.rejects(
      () => upsertRows(p, [row('A-4', { asset_type: 'anomaly-detector' }), row('D-3')], ALERTS_SHEET),
      /refusing to write/
    );
    assert.deepEqual([...(await readRows(p, ALERTS_SHEET)).keys()], ['A-3'], 'A-4 must not have landed');
  });

  it('writes the decision dropdown and the how-to sheet for the alerts sheet too', async () => {
    const p = join(dir, 'alerts-only.xlsx');
    await upsertRows(p, [row('A-5', { asset_type: 'anomaly-detector' })], ALERTS_SHEET);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet(ALERTS_SHEET)!;
    const header = (ws.getRow(1).values as ExcelJS.CellValue[]).slice(1).map((v) => cellStr(v));
    const dv = (ws.getCell(2, header.indexOf('decision') + 1) as any).dataValidation;
    assert.ok(dv, 'decision dropdown present on the alerts sheet');
    const how = wb.getWorksheet('how-to')!;
    const text = (how.getColumn(1).values as ExcelJS.CellValue[]).map((v) => cellStr(v)).join('\n');
    assert.match(text, /SHEET "alerts"/, 'the guidance explains the alerts sheet');
  });
});

describe('alerts-only columns: review_batch and publish_override', () => {
  const headerOf = (ws: ExcelJS.Worksheet): string[] =>
    (ws.getRow(1).values as ExcelJS.CellValue[]).slice(1).map((v) => cellStr(v));
  const alertRow = (id: string, over: Partial<TrackerRow> = {}): TrackerRow =>
    row(id, { asset_type: 'anomaly-detector', ...over });

  it('alerts sheet gets review_batch and publish_override, migration sheet does not', async () => {
    const p = join(dir, 'alert-cols.xlsx');
    await upsertRows(p, [alertRow('A-1', { review_batch: 'batch-03' })], ALERTS_SHEET);
    await upsertRows(p, [row('D-1')], MIGRATION_SHEET);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const alerts = headerOf(wb.getWorksheet(ALERTS_SHEET)!);
    const migration = headerOf(wb.getWorksheet(MIGRATION_SHEET)!);
    assert.ok(alerts.includes('review_batch'), 'alerts has review_batch');
    assert.ok(alerts.includes('publish_override'), 'alerts has publish_override');
    assert.ok(!migration.includes('review_batch'), 'migration has no review_batch');
    assert.ok(!migration.includes('publish_override'), 'migration has no publish_override');

    const rec = (await readRows(p, ALERTS_SHEET)).get('A-1')!;
    assert.equal(rec['review_batch'], 'batch-03');
    assert.equal(rec['publish_override'], '');
  });

  it('adds the new columns to an alerts sheet created before they existed', async () => {
    const p = join(dir, 'alert-evolve.xlsx');
    // An alerts sheet as it was before these columns: the base headers only.
    const old = new ExcelJS.Workbook();
    const oldWs = old.addWorksheet(ALERTS_SHEET);
    [...TOOL_COLUMNS, ...HUMAN_COLUMNS].forEach((c, i) => {
      oldWs.getRow(1).getCell(i + 1).value = c.header;
    });
    const oldHdr = headerOf(oldWs);
    oldWs.getCell(2, oldHdr.indexOf('asset_id') + 1).value = 'A-1';
    oldWs.getCell(2, oldHdr.indexOf('decision') + 1).value = 'In Progress';
    await old.xlsx.writeFile(p);

    await upsertRows(p, [alertRow('A-1', { review_batch: 'batch-07' })], ALERTS_SHEET);
    const rec = (await readRows(p, ALERTS_SHEET)).get('A-1')!;
    assert.equal(rec['review_batch'], 'batch-07');
    assert.ok('publish_override' in rec, 'publish_override header added');
    assert.equal(rec['decision'], 'In Progress', 'the reviewer decision is untouched');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const hdr = headerOf(wb.getWorksheet(ALERTS_SHEET)!);
    assert.equal(new Set(hdr).size, hdr.length, 'no header was overwritten or duplicated');
    assert.ok(hdr.includes('notes'));
  });

  it('never prunes a row whose only human input is a publish_override', async () => {
    const p = join(dir, 'alert-prune.xlsx');
    await upsertRows(p, [alertRow('A-1'), alertRow('A-2')], ALERTS_SHEET);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet(ALERTS_SHEET)!;
    const hdr = headerOf(ws);
    const idCol = hdr.indexOf('asset_id') + 1;
    const ovCol = hdr.indexOf('publish_override') + 1;
    ws.eachRow((rw, n) => {
      if (n > 1 && cellStr(rw.getCell(idCol).value) === 'A-1') rw.getCell(ovCol).value = 'Publish per resource';
    });
    await wb.xlsx.writeFile(p);

    const res = await pruneRowsNotInScope(p, new Set(), ALERTS_SHEET);
    assert.equal(res.keptHuman, 1);
    assert.equal(res.removed, 1);
    assert.deepEqual([...(await readRows(p, ALERTS_SHEET)).keys()], ['A-1']);
  });

  it('publish_override survives tool writes', async () => {
    const p = join(dir, 'alert-override.xlsx');
    await upsertRows(p, [alertRow('A-1')], ALERTS_SHEET);

    // A reviewer picks an override by hand.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet(ALERTS_SHEET)!;
    const col = headerOf(ws).indexOf('publish_override') + 1;
    assert.ok(col > 0);
    ws.getCell(2, col).value = 'Publish without entity';
    await wb.xlsx.writeFile(p);

    // The tool re-upserts the row (new status, new batch). It must not touch the cell.
    await upsertRows(p, [alertRow('A-1', { status: 'staged', review_batch: 'batch-04' })], ALERTS_SHEET);
    const rec = (await readRows(p, ALERTS_SHEET)).get('A-1')!;
    assert.equal(rec['publish_override'], 'Publish without entity');
    assert.equal(rec['status'], 'staged');
    assert.equal(rec['review_batch'], 'batch-04');
  });

  it('publish_override cells carry the dropdown', async () => {
    const p = join(dir, 'alert-dropdown.xlsx');
    await upsertRows(p, [alertRow('A-1'), alertRow('A-2')], ALERTS_SHEET);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet(ALERTS_SHEET)!;
    const col = headerOf(ws).indexOf('publish_override') + 1;
    for (const r of [2, 3]) {
      const dv = (ws.getCell(r, col) as any).dataValidation;
      assert.ok(dv, `row ${r} has a dropdown`);
      assert.deepEqual(dv.formulae, [
        '"Publish per resource,Publish without entity,Owner change reviewed,' +
          'Owner change reviewed + Publish per resource,Owner change reviewed + Publish without entity"',
      ]);
    }
  });

  it("the override dropdown lists the five values and stays within Excel's 255-character list limit", async () => {
    const p = join(dir, 'alert-dropdown-limit.xlsx');
    await upsertRows(p, [alertRow('A-1')], ALERTS_SHEET);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet(ALERTS_SHEET)!;
    const dv = (ws.getCell(2, headerOf(ws).indexOf('publish_override') + 1) as any).dataValidation;
    const list = String(dv.formulae[0]).replace(/^"|"$/g, '');
    assert.equal(list.split(',').length, 5);
    assert.ok(list.includes('Owner change reviewed'));
    assert.ok(list.length <= 255, `list is ${list.length} characters`);
  });

  it('describes publish_override on the how-to sheet', async () => {
    const p = join(dir, 'alert-howto.xlsx');
    await upsertRows(p, [alertRow('A-1')], ALERTS_SHEET);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const text = (wb.getWorksheet('how-to')!.getColumn(1).values as ExcelJS.CellValue[]).map((v) => cellStr(v)).join('\n');
    assert.match(text, /publish_override/);
  });
});

describe('a header cell someone cleared in Excel', () => {
  // Prod 2026-12-01: the `pre_promote_version` header (column 21) was blank. Adding the "missing"
  // column at header.size + 1 landed on column 29, the reviewers' `notes`, and the publish run then
  // wrote 182 pre-promote versions over their notes. The next write flipped the header back.
  const headerOf = (ws: ExcelJS.Worksheet): string[] =>
    (ws.getRow(1).values as ExcelJS.CellValue[]).slice(1).map((v) => cellStr(v));

  it('re-adds the missing column after the last one, never on top of notes', async () => {
    const p = join(dir, 'blank-header.xlsx');
    await upsertRows(p, [row('a')]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(p);
    const ws = wb.getWorksheet(MIGRATION_SHEET)!;
    const hdr = headerOf(ws);
    ws.getCell(2, hdr.indexOf('notes') + 1).value = 'reviewer wrote this';
    ws.getCell(1, hdr.indexOf('pre_promote_version') + 1).value = null;
    await wb.xlsx.writeFile(p);

    await upsertRows(p, [row('a', { status: 'promoted', pre_promote_version: 12 })]);
    let rec = (await readRows(p)).get('a')!;
    assert.equal(rec['notes'], 'reviewer wrote this', 'the reviewer note survives');
    assert.equal(String(rec['pre_promote_version']), '12');

    await upsertRows(p, [row('a', { status: 'promoted' })]);
    rec = (await readRows(p)).get('a')!;
    assert.equal(rec['notes'], 'reviewer wrote this', 'and survives the next write too');
    assert.equal(String(rec['pre_promote_version']), '12');

    const after = new ExcelJS.Workbook();
    await after.xlsx.readFile(p);
    const names = headerOf(after.getWorksheet(MIGRATION_SHEET)!).filter(Boolean);
    assert.equal(new Set(names).size, names.length, 'no header duplicated');
    assert.ok(names.includes('notes'));
  });
});

describe('daily snapshot (never rotates)', () => {
  // The rolling autobackups keep 5, all next to the tracker in OneDrive; on 2026-12-01 they had all
  // rotated past the damage before anyone noticed. One copy per day, outside OneDrive, never pruned.
  it('keeps the first copy of each day, grouped by the tracker folder, and never deletes one', async () => {
    const { mkdirSync, writeFileSync, readFileSync, readdirSync } = await import('node:fs');
    const folder = join(dir, 'daily-src', 'Team Folder');
    mkdirSync(folder, { recursive: true });
    const src = join(folder, 'tracker-x.xlsx');
    const snaps = join(dir, 'daily-snaps');

    writeFileSync(src, 'start of day 1');
    const first = dailySnapshot(src, { dir: snaps, now: new Date(2026, 11, 1, 9, 0) });
    assert.equal(first, join(snaps, 'Team Folder', 'tracker-x.2026-12-01.xlsx'));
    assert.equal(readFileSync(first!, 'utf8'), 'start of day 1');

    writeFileSync(src, 'later on day 1');
    assert.equal(dailySnapshot(src, { dir: snaps, now: new Date(2026, 11, 1, 17, 0) }), undefined);
    assert.equal(readFileSync(first!, 'utf8'), 'start of day 1', 'the first copy of the day is kept');

    for (let d = 2; d <= 12; d++) dailySnapshot(src, { dir: snaps, now: new Date(2026, 11, d, 9, 0) });
    const kept = readdirSync(join(snaps, 'Team Folder'));
    assert.equal(kept.length, 12, 'one per day, none pruned');
    assert.ok(kept.includes('tracker-x.2026-12-01.xlsx'));
  });

  it('takes none of a tracker in the temp folder (test scratch files)', async () => {
    const { existsSync } = await import('node:fs');
    const snaps = join(dir, 'daily-snaps-tmp');
    const prev = process.env['DT_TRACKER_SNAPSHOT_DIR'];
    process.env['DT_TRACKER_SNAPSHOT_DIR'] = snaps;
    try {
      const p = join(dir, 'scratch.xlsx');
      await upsertRows(p, [row('a')]);
      await upsertRows(p, [row('a', { status: 'staged' })]);
      assert.equal(existsSync(snaps), false);
    } finally {
      if (prev === undefined) delete process.env['DT_TRACKER_SNAPSHOT_DIR'];
      else process.env['DT_TRACKER_SNAPSHOT_DIR'] = prev;
    }
  });
});
