/**
 * release-outcomes — what the release app's batch page already knows from the
 * functions' own answers, and the line it shows when a publish run ends.
 *
 * A publish confirms its write by re-reading the live alert, and a check that
 * answers "recorded" read an alert that already carries the published value.
 * The batch view can't see either for a while: the written query differs from
 * the tile (the publish adds the entity and a name column), and the release log
 * and the audit log reach Grail some seconds after the write. BSY, 2026-12-22:
 * the page reloaded within a second of the publish and still said Ready; a
 * second try answered "Already published".
 *
 * Types only from alert-release.ts, so the UI bundle doesn't pull the server
 * logic in. Pure and tested (release-outcomes.test.ts).
 */
import type { AlertRow, CheckResult, PublishResult } from './alert-release.ts';

export type Outcome<T> = T | { error: string };

function confirmedPublished(check: Outcome<CheckResult> | undefined, publish: Outcome<PublishResult> | undefined): boolean {
  if (publish && !('error' in publish) && (publish.result === 'published' || publish.result === 'recorded')) return true;
  return !!check && !('error' in check) && check.result === 'recorded';
}

/**
 * The rows to show: one the server still calls ready but this page saw
 * published shows Published. Every other state is the server's, read from the
 * live alert after the publish (an owner edit since, the alert deleted).
 */
export function withSessionPublishes(
  rows: AlertRow[],
  checks: Record<string, Outcome<CheckResult>>,
  publishes: Record<string, Outcome<PublishResult>>,
): AlertRow[] {
  const shown = rows.map((r): AlertRow => (r.state === 'ready' && confirmedPublished(checks[r.objectId], publishes[r.objectId]) ? { ...r, state: 'published' } : r));
  return shown.every((r, i) => r === rows[i]) ? rows : shown;
}

export interface CheckVerdict {
  /** Shown as a coloured chip, so a pass or a fail reads at a glance. */
  label: string;
  color: 'success' | 'warning' | 'critical' | 'neutral';
  /** The lines under it: what the check found. */
  detail: string[];
}

/**
 * A check's answer as a verdict and its details. A gate that stops the alert
 * is "Does not pass"; a check that ran out of time is "Not checked" (amber),
 * since the alert itself may be fine; a refused token is "Stopped".
 */
export function checkVerdict(r: Outcome<CheckResult> | undefined): CheckVerdict | undefined {
  if (!r) return undefined;
  if ('error' in r) return { label: 'Check failed', color: 'critical', detail: [r.error] };
  if (r.result === 'ready') return { label: 'Passes', color: 'success', detail: [...(r.series !== undefined ? [`${r.series} series`] : []), ...r.reasons] };
  if (r.result === 'recorded') return { label: 'Already published', color: 'neutral', detail: [] };
  if (r.gate === 'took too long') return { label: 'Not checked', color: 'warning', detail: r.reasons };
  const detail = [`${r.gate}: ${r.reasons[0] ?? ''}`, ...r.reasons.slice(1)];
  return { label: r.stop ? 'Stopped' : 'Does not pass', color: 'critical', detail };
}

export interface PublishRunSummary {
  variant: 'success' | 'warning' | 'critical';
  title: string;
  text: string;
  /** Published now or found already published: what Health will list. */
  published: number;
}

export const TOKEN_REFUSED = "the app's token was refused. Tell the migration team.";

/** The message for the end of a publish run of `total` alerts. */
export function publishRunSummary(results: Array<Outcome<PublishResult>>, total: number, stopped: boolean, at: Date): PublishRunSummary {
  let published = 0;
  let already = 0;
  let skipped = 0;
  let failed = 0;
  for (const r of results) {
    if ('error' in r || r.result === 'failed') failed++;
    else if (r.result === 'skipped') skipped++;
    else if (r.result === 'recorded') already++;
    else published++;
  }
  const notSent = Math.max(0, total - results.length);
  const counts = [`${published} published`];
  if (already) counts.push(`${already} already published`);
  if (skipped) counts.push(`${skipped} skipped`);
  if (failed) counts.push(`${failed} failed`);
  if (notSent) counts.push(`${notSent} not sent`);
  const parts = [`${counts.join(', ')} (${at.toISOString().slice(11, 16)} UTC).`];
  if (published + already) parts.push('They show as Published below. Health lists them once Grail has the change, which can take a few minutes.');
  if (skipped + failed) parts.push('The Publish column says why for the others.');
  if (stopped) parts.push(`Stopped: ${TOKEN_REFUSED}`);
  const variant = stopped ? 'critical' : skipped + failed + notSent > 0 || published + already === 0 ? 'warning' : 'success';
  return { variant, title: stopped ? 'Publishing stopped' : 'Publishing finished', text: parts.join(' '), published: published + already };
}
