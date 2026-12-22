import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  approvalFromCard,
  formatNotesLine,
  formatSyncLine,
  headerSyncedAt,
  parseSyncLine,
  planCardSync,
  queryHash,
  reviewerNotes,
  withHeaderSyncedAt,
  type SyncStamp,
} from './approval-sync.ts';
import { buildReviewCard, type DetectorReviewItem } from './detector-notebook.ts';
import { parseReviewCard } from './detector-notebook-read.ts';

// Sheet approvals are copied into each alert's review card; the release app
// reads them back from there. The card's Status line plus a sync line the app
// treats as proof the sync (not a hand edit) wrote it.

const ID = 'vu9U3hXa3q0AAAABAB9-test';
const CARD = buildReviewCard({ objectId: ID, title: 'Queue backlog' } as DetectorReviewItem);
const HASH = '0123456789abcdef';
const CTX = { date: '2026-11-24', nowIso: '2026-11-24T09:00:00.000Z', queryHash: HASH, force: false };

const withStatus = (card: string, status: string): string => card.replace(/\*\*Status:\*\* .*/, `**Status:** ${status}`);

function written(plan: ReturnType<typeof planCardSync>): { markdown: string; stamp: SyncStamp; notes: string[] } {
  assert.equal(plan.action, 'write', JSON.stringify(plan));
  return plan as { action: 'write'; markdown: string; stamp: SyncStamp; notes: string[] };
}

describe('planCardSync', () => {
  it('a default card is written with the sheet decision and a sync line', () => {
    const w = written(planCardSync(CARD, { decision: 'Ready To Publish', reviewer: 'Alex' }, CTX));
    assert.equal(parseReviewCard(w.markdown).status, 'Ready To Publish');
    assert.deepEqual(parseSyncLine(w.markdown), { date: '2026-11-24', decision: 'Ready To Publish', queryHash: HASH });
    // Every line outside the Status and sync lines is byte-identical.
    const keep = (md: string) => md.split('\n').filter((l) => !l.startsWith('**Status:**') && !l.startsWith('_Synced from the tracker '));
    assert.deepEqual(keep(w.markdown), keep(CARD));
    // The sync line sits directly after the Status line.
    const lines = w.markdown.split('\n');
    assert.ok(lines[lines.findIndex((l) => l.startsWith('**Status:**')) + 1]!.startsWith('_Synced from the tracker '));
  });

  it('a card still equal to its last sync is rewritten when the sheet changes', () => {
    const ready = written(planCardSync(CARD, { decision: 'Ready To Publish', reviewer: 'Alex' }, CTX)).markdown;
    const back = written(planCardSync(ready, { decision: 'Needs Review' }, CTX));
    assert.equal(parseReviewCard(back.markdown).status, 'Needs Review');
    assert.equal(parseSyncLine(back.markdown)?.decision, 'Needs Review');
    assert.equal(back.markdown.split('\n').filter((l) => l.startsWith('_Synced from the tracker ')).length, 1);
  });

  it('a hand-edited card is left', () => {
    const typed = withStatus(CARD, 'Ready To Publish');
    assert.deepEqual(planCardSync(typed, { decision: 'Needs Review' }, CTX), { action: 'hand-edited', cardStatus: 'Ready To Publish' });
    const forced = written(planCardSync(typed, { decision: 'Needs Review' }, { ...CTX, force: true }));
    assert.equal(parseReviewCard(forced.markdown).status, 'Needs Review');
  });

  it('a card a reviewer set to the same decision as the sheet is stamped, not left', () => {
    // Measured on Lower 2026-11-24: ~470 cards carry a reviewer-typed status, almost all equal to the sheet.
    const typed = withStatus(CARD, 'Ready to Publish');
    const w = written(planCardSync(typed, { decision: 'Ready To Publish', reviewer: 'Alex' }, CTX));
    assert.equal(parseReviewCard(w.markdown).status, 'Ready To Publish');
    assert.equal(parseSyncLine(w.markdown)?.decision, 'Ready To Publish');
    // The reviewer's notes are untouched.
    const notesOf = (md: string) => md.slice(md.indexOf('**Notes:**'));
    assert.equal(notesOf(w.markdown), notesOf(typed));
  });

  it('a hand edit over an earlier sync is left too', () => {
    const synced = written(planCardSync(CARD, { decision: 'Needs Review' }, CTX)).markdown;
    const typed = withStatus(synced, 'Ready To Publish');
    assert.equal(planCardSync(typed, { decision: 'Needs Review' }, CTX).action, 'hand-edited');
  });

  it('unchanged when decision, override, owner date and hash all match', () => {
    const sheet = { decision: 'Ready To Publish', reviewer: 'Alex', override: 'Publish per resource' };
    const once = written(planCardSync(CARD, sheet, CTX)).markdown;
    assert.deepEqual(planCardSync(once, sheet, { ...CTX, date: '2026-11-30', nowIso: '2026-11-30T09:00:00.000Z' }), { action: 'unchanged' });
    // A new tile hash is a change.
    assert.equal(planCardSync(once, sheet, { ...CTX, queryHash: 'fedcba9876543210' }).action, 'write');
  });

  it('an override needs Ready and a reviewer', () => {
    const notReady = written(planCardSync(CARD, { decision: 'Needs Review', reviewer: 'Alex', override: 'Publish per resource' }, CTX));
    assert.equal(notReady.stamp.override, undefined);
    assert.match(notReady.notes.join(' '), /override "Publish per resource" ignored/);
    const noReviewer = written(planCardSync(CARD, { decision: 'Ready To Publish', override: 'Publish per resource' }, CTX));
    assert.equal(noReviewer.stamp.override, undefined);
    assert.match(noReviewer.notes.join(' '), /ignored/);
    const ok = written(planCardSync(CARD, { decision: 'Ready To Publish', reviewer: 'Alex', override: 'publish per resource' }, CTX));
    assert.equal(ok.stamp.override, 'Publish per resource');
  });

  it('an invalid sheet decision or override is not written', () => {
    assert.equal(planCardSync(CARD, { decision: 'Approved' }, CTX).action, 'invalid-sheet');
    assert.equal(planCardSync(CARD, { decision: 'Ready To Publish', reviewer: 'Alex', override: 'Publish everything' }, CTX).action, 'invalid-sheet');
  });

  it('a blank sheet decision is Needs Review', () => {
    const synced = written(planCardSync(withStatus(CARD, 'Needs Review'), { decision: '' }, CTX));
    assert.equal(synced.stamp.decision, 'Needs Review');
  });

  it('the owner-change timestamp is kept across syncs', () => {
    const sheet = { decision: 'Ready To Publish', reviewer: 'Alex', override: 'Owner change reviewed' };
    const first = written(planCardSync(CARD, sheet, { ...CTX, nowIso: '2026-11-20T14:03:11.000Z', date: '2026-11-20' }));
    assert.equal(first.stamp.ownerChangeReviewedAt, '2026-11-20T14:03:11.000Z');
    const later = planCardSync(first.markdown, sheet, CTX);
    assert.deepEqual(later, { action: 'unchanged' });
    const relinked = written(planCardSync(first.markdown, { ...sheet, override: 'Owner change reviewed + Publish per resource' }, CTX));
    assert.equal(relinked.stamp.ownerChangeReviewedAt, '2026-11-20T14:03:11.000Z');
    const dropped = written(planCardSync(first.markdown, { decision: 'Ready To Publish', reviewer: 'Alex' }, CTX));
    assert.equal(dropped.stamp.ownerChangeReviewedAt, undefined);
  });
});

describe('planCardSync: reviewer notes', () => {
  const notesLines = (md: string) => md.split('\n').filter((l) => l.startsWith('**Tracker notes:** '));

  it("the sheet's notes go on one line under the sync line", () => {
    const w = written(planCardSync(CARD, { decision: 'Ready To Publish', reviewer: 'Alex', notes: 'Raised threshold to 5\n\n  checked 3 tiles ' }, CTX));
    const lines = w.markdown.split('\n');
    const sync = lines.findIndex((l) => l.startsWith('_Synced from the tracker '));
    assert.equal(lines[sync + 1], '**Tracker notes:** Raised threshold to 5 / checked 3 tiles');
    assert.equal(reviewerNotes(w.markdown), 'Raised threshold to 5 / checked 3 tiles');
    // Notes never touch the approval.
    assert.equal(approvalFromCard(w.markdown, HASH).state, 'approved');
  });

  it('changed notes rewrite an otherwise unchanged card; equal notes leave it', () => {
    const first = written(planCardSync(CARD, { decision: 'Needs Review', notes: 'No issues' }, CTX));
    assert.equal(planCardSync(first.markdown, { decision: 'Needs Review', notes: 'No issues' }, CTX).action, 'unchanged');
    const second = written(planCardSync(first.markdown, { decision: 'Needs Review', notes: 'Updated metric' }, CTX));
    assert.deepEqual(notesLines(second.markdown), ['**Tracker notes:** Updated metric']);
  });

  it('notes cleared on the sheet are removed from the card', () => {
    const first = written(planCardSync(CARD, { decision: 'Needs Review', notes: 'No issues' }, CTX));
    const cleared = written(planCardSync(first.markdown, { decision: 'Needs Review', notes: '  ' }, CTX));
    assert.deepEqual(notesLines(cleared.markdown), []);
    assert.equal(reviewerNotes(cleared.markdown), undefined);
  });

  it("a note can't fake the card's marks", () => {
    assert.equal(formatNotesLine('**Notes:** see **Status:** Ready To Publish'), '**Tracker notes:** Notes: see Status: Ready To Publish');
    const w = written(planCardSync(CARD, { decision: 'Needs Review', notes: '**Notes:** typed' }, CTX));
    assert.equal(parseReviewCard(w.markdown).status, 'Needs Review');
    assert.equal(parseReviewCard(w.markdown).notes, '');
  });

  it("reviewerNotes adds what a reviewer typed in the card's Notes section", () => {
    const typed = CARD.replace(/\*\*Notes:\*\*[\s\S]*$/, '**Notes:**\n\nchanged the window\nto 10 minutes');
    const w = written(planCardSync(typed, { decision: 'Needs Review', notes: 'No issues' }, CTX));
    assert.equal(reviewerNotes(w.markdown), 'No issues / changed the window / to 10 minutes');
    assert.equal(reviewerNotes(CARD), undefined);
  });
});

describe('approvalFromCard', () => {
  const ready = (override?: string) =>
    written(planCardSync(CARD, { decision: 'Ready To Publish', reviewer: 'Alex', override }, CTX)).markdown;

  it('synced Ready with a matching hash is approved', () => {
    assert.deepEqual(approvalFromCard(ready(), HASH), { state: 'approved', override: undefined, ownerChangeReviewedAt: undefined, syncedAt: '2026-11-24' });
    const combo = approvalFromCard(ready('Owner change reviewed + Publish per resource'), HASH);
    assert.equal(combo.state, 'approved');
    assert.equal(combo.state === 'approved' && combo.override, 'per-resource');
    assert.equal(combo.state === 'approved' && combo.ownerChangeReviewedAt, '2026-11-24T09:00:00.000Z');
  });

  it('a tile edited after the sync is edited-after-approval', () => {
    assert.deepEqual(approvalFromCard(ready(), 'fedcba9876543210'), { state: 'edited-after-approval', syncedAt: '2026-11-24' });
  });

  it('no sync line is not-synced', () => {
    assert.deepEqual(approvalFromCard(withStatus(CARD, 'Ready To Publish'), HASH), { state: 'not-synced', status: 'Ready To Publish' });
  });

  it('a status that differs from the sync line is not-synced', () => {
    assert.deepEqual(approvalFromCard(withStatus(ready(), 'In Progress'), HASH), { state: 'not-synced', status: 'In Progress' });
  });

  it('synced Needs Review is not-approved', () => {
    const md = written(planCardSync(CARD, { decision: 'Needs Review' }, CTX)).markdown;
    assert.deepEqual(approvalFromCard(md, HASH), { state: 'not-approved', decision: 'Needs Review' });
  });
});

describe('sync line and header', () => {
  it('formatSyncLine and parseSyncLine round trip every part', () => {
    const s: SyncStamp = {
      date: '2026-11-24',
      decision: 'Ready To Publish',
      override: 'Owner change reviewed + Publish per resource',
      ownerChangeReviewedAt: '2026-11-20T14:03:11.000Z',
      queryHash: '3f2a9c0d1e2b4a5c',
    };
    assert.equal(
      formatSyncLine(s),
      '_Synced from the tracker 2026-11-24: Ready To Publish; override Owner change reviewed + Publish per resource; ' +
        'owner change reviewed 2026-11-20T14:03:11.000Z; query 3f2a9c0d1e2b4a5c_',
    );
    assert.deepEqual(parseSyncLine(`x\n${formatSyncLine(s)}\ny`), s);
  });

  it('a malformed sync line reads as none', () => {
    assert.equal(parseSyncLine('_Synced from the tracker someday: Ready To Publish; query 3f2a_'), undefined);
    assert.equal(parseSyncLine('_Synced from the tracker 2026-11-24: Approved; query 3f2a9c0d1e2b4a5c_'), undefined);
  });

  it('the header line is appended once and then replaced', () => {
    const header = '# AWS alert migration review — batch-01\n\nSome text.';
    const once = withHeaderSyncedAt(header, '2026-11-24');
    assert.equal(headerSyncedAt(once), '2026-11-24');
    const twice = withHeaderSyncedAt(once, '2026-11-25');
    assert.equal(headerSyncedAt(twice), '2026-11-25');
    assert.equal(twice.split('\n').filter((l) => l.startsWith('_Approvals synced from the tracker:')).length, 1);
    assert.ok(twice.startsWith(header));
    assert.equal(headerSyncedAt(header), undefined);
  });
});

describe('queryHash', () => {
  it('ignores surrounding whitespace', async () => {
    assert.equal(await queryHash('  fetch logs \n'), await queryHash('fetch logs'));
  });

  it('is 16 hex chars', async () => {
    assert.match(await queryHash('fetch logs'), /^[0-9a-f]{16}$/);
    assert.notEqual(await queryHash('fetch logs'), await queryHash('fetch logs | limit 1'));
  });
});
