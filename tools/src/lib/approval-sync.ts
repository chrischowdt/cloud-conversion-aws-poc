/**
 * approval-sync — copy the workbook's alert decisions into the review notebooks,
 * and read them back for the release app.
 *
 * Reviewers record decisions on the `alerts` sheet, not in the notebook cards.
 * The release app can't read the workbook, so `sync-alert-approvals` writes each
 * alert's decision onto its card's Status line plus one sync line:
 *
 *   _Synced from the tracker 2026-11-24: Ready To Publish; override …; owner change reviewed <iso>; query <hash>_
 *   **Tracker notes:** <the row's notes, if any>
 *
 * The notes line only informs the app's operators (reviewerNotes); it never
 * counts toward approval.
 *
 * The app counts an alert as approved only when the Status line equals the sync
 * line's decision, that decision is Ready To Publish, and the tile's query still
 * has the hash the sync saw. A Status a person typed without a matching sync
 * line never approves anything: the sheet stays the only approval.
 *
 * No Node imports: the release app bundles this.
 */

import {
  DEFAULT_DECISION,
  PUBLISH_OVERRIDES,
  READY_TO_PUBLISH,
  canonicalDecision,
  parseOverrideCell,
  type DecisionState,
  type OverrideCell,
  type PublishOverride,
  type PublishOverrideText,
} from './decision-states.ts';
import { REVIEW_STATUS_MARK, parseReviewCard } from './detector-notebook-read.ts';

export interface SyncStamp {
  /** YYYY-MM-DD of the sync that wrote the line. */
  date: string;
  decision: DecisionState;
  override?: PublishOverrideText;
  /** When the sync first saw an "Owner change reviewed" override (ISO); kept across syncs. */
  ownerChangeReviewedAt?: string;
  queryHash: string;
}

const SYNC_PREFIX = '_Synced from the tracker ';
const HEADER_PREFIX = '_Approvals synced from the tracker:';

/** First 16 hex characters of SHA-256 over the trimmed query. */
export async function queryHash(query: string): Promise<string> {
  // A fresh Uint8Array: TypeScript 6's WebCrypto types refuse Uint8Array<ArrayBufferLike>.
  const bytes = new Uint8Array(new TextEncoder().encode(query.trim()));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

export function formatSyncLine(s: SyncStamp): string {
  const parts = [`${s.date}: ${s.decision}`];
  if (s.override) parts.push(`override ${s.override}`);
  if (s.ownerChangeReviewedAt) parts.push(`owner change reviewed ${s.ownerChangeReviewedAt}`);
  parts.push(`query ${s.queryHash}`);
  return `${SYNC_PREFIX}${parts.join('; ')}_`;
}

const isSyncLine = (l: string): boolean => l.startsWith(SYNC_PREFIX);

export function parseSyncLine(cardMarkdown: string): SyncStamp | undefined {
  const line = cardMarkdown.split('\n').find(isSyncLine);
  if (!line) return undefined;
  const body = line.slice(SYNC_PREFIX.length).replace(/_\s*$/, '');
  const head = /^(\d{4}-\d{2}-\d{2}): (.*)$/.exec(body);
  if (!head) return undefined;
  const [first, ...rest] = head[2]!.split('; ');
  const decision = canonicalDecision(first);
  if (!decision) return undefined;
  const stamp: SyncStamp = { date: head[1]!, decision, queryHash: '' };
  for (const part of rest) {
    if (part.startsWith('override ')) {
      const text = part.slice('override '.length);
      const known = PUBLISH_OVERRIDES.find((o) => o === text);
      if (!known) return undefined;
      stamp.override = known;
    } else if (part.startsWith('owner change reviewed ')) {
      stamp.ownerChangeReviewedAt = part.slice('owner change reviewed '.length);
    } else if (part.startsWith('query ')) {
      stamp.queryHash = part.slice('query '.length);
    } else {
      return undefined;
    }
  }
  if (!/^[0-9a-f]{16}$/.test(stamp.queryHash)) return undefined;
  return stamp;
}

export interface SheetDecision {
  decision?: string;
  override?: string;
  reviewer?: string;
  /** The row's `notes` cell, copied onto the card for the release app. */
  notes?: string;
}

const NOTES_PREFIX = '**Tracker notes:** ';
const isNotesLine = (l: string): boolean => l.startsWith(NOTES_PREFIX);

/**
 * The card line carrying the sheet's notes: one line, the cell's lines joined
 * with " / ". `**` is dropped so a note can't fake the card's Status or Notes
 * marks. Undefined for a blank cell.
 */
export function formatNotesLine(raw: string | undefined): string | undefined {
  const text = (raw ?? '')
    .split(/\r?\n/)
    .map((l) => l.replaceAll('**', '').trim())
    .filter(Boolean)
    .join(' / ');
  return text ? `${NOTES_PREFIX}${text}` : undefined;
}

/** What the release app shows as reviewer notes: the synced sheet notes, then anything typed in the card's Notes section. */
export function reviewerNotes(cardMarkdown: string): string | undefined {
  const synced = cardMarkdown.split('\n').find(isNotesLine)?.slice(NOTES_PREFIX.length).trim();
  const typed = parseReviewCard(cardMarkdown)
    .notes.split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' / ');
  const all = [synced, typed].filter((n): n is string => !!n);
  return all.length ? all.join(' / ') : undefined;
}

export type CardSyncPlan =
  | { action: 'write'; markdown: string; stamp: SyncStamp; notes: string[] }
  | { action: 'unchanged' }
  | { action: 'hand-edited'; cardStatus: string }
  | { action: 'invalid-sheet'; reason: string };

const sameStamp = (a: SyncStamp, b: SyncStamp): boolean =>
  a.decision === b.decision &&
  a.override === b.override &&
  a.ownerChangeReviewedAt === b.ownerChangeReviewedAt &&
  a.queryHash === b.queryHash;

/**
 * What the sync does to one card.
 * `ctx.date` is the sync line's date; `ctx.nowIso` stamps a new owner-change
 * sign-off, so an owner change later the same day still blocks.
 */
export function planCardSync(
  cardMarkdown: string,
  sheet: SheetDecision | undefined,
  ctx: { date: string; nowIso: string; queryHash: string; force: boolean },
): CardSyncPlan {
  const rawDecision = (sheet?.decision ?? '').trim();
  const decision = rawDecision ? canonicalDecision(rawDecision) : DEFAULT_DECISION;
  if (!decision) return { action: 'invalid-sheet', reason: `decision "${rawDecision}" is not on the list` };

  const cell = parseOverrideCell(sheet?.override);
  if (cell === 'invalid') return { action: 'invalid-sheet', reason: `publish_override "${(sheet?.override ?? '').trim()}" is not on the list` };

  const card = parseReviewCard(cardMarkdown);
  const previous = parseSyncLine(cardMarkdown);
  const ours = previous ? card.status === previous.decision : card.status === DEFAULT_DECISION;
  // A status a reviewer typed that already says what the sheet says overwrites
  // nothing of theirs: it is stamped. Only a typed status that disagrees is left.
  const agrees = card.status === decision;
  if (!ours && !agrees && !ctx.force) return { action: 'hand-edited', cardStatus: String(card.status) };

  const notes: string[] = [];
  let kept: OverrideCell | undefined = cell;
  if (cell && (decision !== READY_TO_PUBLISH || !(sheet?.reviewer ?? '').trim())) {
    notes.push(`override "${cell.text}" ignored: it counts only on a Ready To Publish row with a reviewer.`);
    kept = undefined;
  }

  const stamp: SyncStamp = { date: ctx.date, decision, queryHash: ctx.queryHash };
  if (kept) stamp.override = kept.text;
  if (kept?.ownerChangeReviewed) stamp.ownerChangeReviewedAt = previous?.ownerChangeReviewedAt ?? ctx.nowIso;

  const notesLine = formatNotesLine(sheet?.notes);
  const sameNotes = cardMarkdown.split('\n').find(isNotesLine) === notesLine;
  if (previous && ours && card.status === decision && sameStamp(previous, stamp) && sameNotes) return { action: 'unchanged' };

  const lines = cardMarkdown.split('\n').filter((l) => !isSyncLine(l) && !isNotesLine(l));
  const statusIdx = lines.findIndex((l) => l.includes(REVIEW_STATUS_MARK));
  if (statusIdx < 0) return { action: 'hand-edited', cardStatus: '(no Status line)' };
  lines.splice(statusIdx, 1, `${REVIEW_STATUS_MARK} ${decision}`, formatSyncLine(stamp), ...(notesLine ? [notesLine] : []));
  return { action: 'write', markdown: lines.join('\n'), stamp, notes };
}

export type Approval =
  | { state: 'approved'; override?: PublishOverride; ownerChangeReviewedAt?: string; syncedAt: string }
  | { state: 'not-approved'; decision: string }
  | { state: 'not-synced'; status: string }
  | { state: 'edited-after-approval'; syncedAt: string };

/** Whether a card approves its alert for the release app (see the module comment). */
export function approvalFromCard(cardMarkdown: string, tileQueryHash: string): Approval {
  const card = parseReviewCard(cardMarkdown);
  const stamp = parseSyncLine(cardMarkdown);
  if (!stamp || card.status !== stamp.decision) return { state: 'not-synced', status: String(card.status) };
  if (stamp.decision !== READY_TO_PUBLISH) return { state: 'not-approved', decision: stamp.decision };
  if (stamp.queryHash !== tileQueryHash) return { state: 'edited-after-approval', syncedAt: stamp.date };
  const cell = parseOverrideCell(stamp.override);
  return {
    state: 'approved',
    override: cell && cell !== 'invalid' ? cell.entity : undefined,
    ownerChangeReviewedAt: stamp.ownerChangeReviewedAt,
    syncedAt: stamp.date,
  };
}

/** The batch header card with its "approvals synced" line set to `date` (added once, then replaced). */
export function withHeaderSyncedAt(headerMarkdown: string, date: string): string {
  const lines = headerMarkdown.split('\n').filter((l) => !l.startsWith(HEADER_PREFIX));
  while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();
  return [...lines, '', `${HEADER_PREFIX} ${date}_`].join('\n');
}

export function headerSyncedAt(headerMarkdown: string): string | undefined {
  const line = headerMarkdown.split('\n').find((l) => l.startsWith(HEADER_PREFIX));
  return line ? line.slice(HEADER_PREFIX.length).replace(/_\s*$/, '').trim() : undefined;
}
