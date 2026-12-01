/**
 * drift-merge — decide what to do with a reviewed dashboard whose ORIGINAL its
 * owner edited while the copy sat in review.
 *
 *   base   = the downloaded original the copy was staged from
 *   ours   = the review copy as it is NOW (the migration + the reviewer's fixes)
 *   theirs = the original as it is NOW (the owner's edits)
 *
 * The merge is only honest against the true base: if the download is not the
 * version the copy was staged from, an owner edit made before the download
 * would look like the reviewer's, and one made after it like nothing at all.
 * So a version mismatch refuses rather than guesses.
 *
 * A conflict (both sides changed the same non-presentation leaf: usually a
 * query the owner edited and the migration rewrote) is never written: keeping
 * the migration side would drop the owner's change without anyone choosing to.
 *
 * Pure — no fs/fetch.
 */

import { threeWayMerge, type MergeReport } from './three-way-merge.ts';

export type DriftMergePlan =
  | { kind: 'no-drift' }
  | { kind: 'no-base'; reason: string }
  | { kind: 'conflicts'; report: MergeReport }
  | { kind: 'merged'; merged: unknown; report: MergeReport };

export interface DriftMergeInput {
  /** The tracker's based_on_version: the original's version the copy was staged from. */
  basedOn?: number;
  /** Version of the downloaded original on disk. */
  stagedVersion?: number;
  /** Version of the live original. */
  liveVersion?: number;
  base: unknown;
  ours: unknown;
  theirs: unknown;
}

export function planDriftMerge(i: DriftMergeInput): DriftMergePlan {
  if (i.basedOn !== undefined && i.liveVersion === i.basedOn) return { kind: 'no-drift' };
  if (i.basedOn === undefined) {
    return { kind: 'no-base', reason: 'the row has no based_on_version, so which original the copy was staged from is unknown' };
  }
  if (i.stagedVersion !== i.basedOn) {
    return {
      kind: 'no-base',
      reason: `the downloaded original is v${i.stagedVersion ?? '?'} but the copy was staged from v${i.basedOn}, so the merge has no true base`,
    };
  }
  const { merged, report } = threeWayMerge(i.base, i.ours, i.theirs);
  if (report.conflicts.length) return { kind: 'conflicts', report };
  return { kind: 'merged', merged, report };
}
