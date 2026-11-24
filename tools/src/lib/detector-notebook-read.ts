/**
 * detector-notebook-read — read a review notebook back: the reviewer's query
 * from a DQL tile, the classic query it was staged from, and the verdict card.
 *
 * Split out of detector-notebook.ts, whose card builders need the rewriter's
 * warning kinds (and so its file-backed lookup tables), so that the release app
 * can bundle the read side. detector-notebook.ts re-exports everything here.
 */

import { DEFAULT_DECISION, canonicalDecision } from './decision-states.ts';
import type { DecisionState } from './decision-states.ts';

// ─── read-back markers ────────────────────────────────────────────────────
// The DQL tile value is wrapped so the objectId travels WITH the text and the
// reviewer's editable region is delimited. All marker lines are `//` comments,
// so the query still runs cleanly in the notebook with the scaffold present.

export const DETECTOR_MARKER_PREFIX = '// [CCT-DETECTOR objectId=';
export const ORIGINAL_MARKER = '// [CCT-ORIGINAL] classic query below — reference only, ignored when run';
export const DETECTOR_MARKER_RE = /^\/\/ \[CCT-DETECTOR objectId=([^\]\s]+)\]/m;

/**
 * Read the reviewer's (possibly edited) query back out of a DQL tile value.
 * Returns the objectId parsed from the marker and the clean query — everything
 * between the marker line and the ORIGINAL block, with the scaffold stripped.
 */
export function parseReviewQuery(value: string): { objectId?: string; query: string } {
  const m = DETECTOR_MARKER_RE.exec(value);
  const objectId = m?.[1];
  let q = value;
  const origIdx = q.indexOf('// [CCT-ORIGINAL]');
  if (origIdx >= 0) q = q.slice(0, origIdx);
  q = q.replace(DETECTOR_MARKER_RE, '').trim();
  return { objectId, query: q };
}

/**
 * The classic query a tile was staged from: every line after the ORIGINAL marker
 * line, with the `// ` that buildReviewQuery put on each line taken off again.
 * Undefined when the marker line is missing (the reviewer deleted it, or the
 * tile never had one).
 */
export function parseOriginalBlock(value: string): string | undefined {
  const lines = value.split('\n');
  const markerIdx = lines.findIndex((l) => l.startsWith('// [CCT-ORIGINAL]'));
  if (markerIdx < 0) return undefined;
  return lines
    .slice(markerIdx + 1)
    .map((l) => l.replace(/^\/\/ ?/, ''))
    .join('\n')
    .trim();
}

/**
 * True when nothing runnable is left in a query: only line comments, block
 * comments and whitespace. A tile whose reviewer commented the whole query out
 * has no query to publish.
 */
export function isEffectivelyEmpty(query: string): boolean {
  return query.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim() === '';
}

// ─── verdict card ─────────────────────────────────────────────────────────

export const REVIEW_STATUS_MARK = '**Status:**';
export const REVIEW_NOTES_MARK = '**Notes:**';
export const REVIEW_TAG = 'CCT-REVIEW objectId=';

export function reviewCardId(objectId: string): string {
  return `review-${objectId}`;
}

export interface ParsedReviewCard {
  objectId?: string;
  status: DecisionState | string;
  notes: string;
  /** True when the reviewer left the card at its default, untouched state. */
  untouched: boolean;
}

/**
 * Read a verdict tile back. Tolerant by design: reviewers will bold things,
 * change case, or add trailing punctuation, and none of that should lose their
 * answer. An unrecognized status is returned verbatim rather than coerced, so a
 * typo surfaces as itself instead of silently becoming an approval.
 */
export function parseReviewCard(markdown: string): ParsedReviewCard {
  // The id runs from the tag to the next whitespace or backtick. (A regex built
  // from a string literal would turn `\s` into a bare "s" and cut the id at its
  // first letter s, so the id pattern is a literal and the tag is found by index.)
  const tagAt = markdown.indexOf(REVIEW_TAG);
  const idM = tagAt >= 0 ? /^[^\s`]+/.exec(markdown.slice(tagAt + REVIEW_TAG.length)) : null;
  const lines = markdown.split('\n');

  let status = '';
  const statusIdx = lines.findIndex((l) => l.includes(REVIEW_STATUS_MARK));
  if (statusIdx >= 0) {
    status = lines[statusIdx]!.slice(lines[statusIdx]!.indexOf(REVIEW_STATUS_MARK) + REVIEW_STATUS_MARK.length)
      .replace(/[*_`]/g, '')
      .trim()
      .replace(/[.,;]+$/, '');
  }
  const canonical = canonicalDecision(status);

  let notes = '';
  const notesIdx = lines.findIndex((l) => l.includes(REVIEW_NOTES_MARK));
  if (notesIdx >= 0) {
    notes = lines
      .slice(notesIdx + 1)
      // Drop the italic placeholder and the status hint blockquote.
      .filter((l) => !/^\s*>/.test(l) && !/^\s*_\(optional/.test(l) && !/^what you changed/.test(l))
      .join('\n')
      .trim();
    if (/^_\(.*\)_$/s.test(notes)) notes = '';
  }

  const resolved = canonical ?? status;
  return {
    objectId: idM?.[0],
    status: resolved || DEFAULT_DECISION,
    notes,
    untouched: (!resolved || resolved === DEFAULT_DECISION) && notes === '',
  };
}

/** Collect every reviewer verdict from a notebook's sections. */
export function collectReviewCards(content: unknown): ParsedReviewCard[] {
  const sections = ((content as { sections?: Array<{ id?: string; type?: string; markdown?: string }> })?.sections ?? []);
  const out: ParsedReviewCard[] = [];
  for (const s of sections) {
    if (s.type !== 'markdown' || typeof s.markdown !== 'string' || !s.markdown.includes(REVIEW_TAG)) continue;
    const parsed = parseReviewCard(s.markdown);
    if (!parsed.objectId && s.id?.startsWith('review-')) parsed.objectId = s.id.slice('review-'.length);
    out.push(parsed);
  }
  return out;
}
