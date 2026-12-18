import { findPullEquivalent, dimRef, NATIVE_DIMS } from './metric-streams.ts';
/**
 * DQL rewriter — applies metric-key + entity-dim transforms to a classic
 * Dynatrace DQL query.
 *
 * Composition (per INTEGRATION.md):
 *   - This module: metric-key swap + recipe application + entity-dim swap
 *     (this project's mapping × dt-migration skill's type table)
 *   - Things this module does NOT attempt: classicEntitySelector parsing,
 *     entity-relationship traversal (`belongs_to[...]`, `runs[...]`),
 *     classic ID rewriting. Those are flagged for manual migration with
 *     references to the relevant skill section.
 *
 * The implementation is pattern-based, not a full DQL parser. It handles
 * the common shapes that appear in dashboard/alert queries; for syntactic
 * edge cases the output flags a warning rather than producing wrong DQL.
 */

import {
  MULTI_NODE_SERVICES,
  isMultiNodeService,
  nodeTypeForCustomDeviceType,
  nodeTypeForMetricService,
  smartscapeDimForNodeType,
} from './aws-service-node-types.ts';
import { parseSelector } from './classic-selector-parser.ts';
import { mzFilterExpression, type MzTagIndex } from './mz-tags.ts';
import { decodeZoneName, unionFilter, zoneMetricFilter, zoneNodeFilter } from './mz-name.ts';
import { enrichedTagDimension } from './enriched-tags.ts';
import { translateSelector, translateSelectorClassic } from './classic-selector-translator.ts';
import { lookupInDac, cloudwatchStatisticForNewKey, isAdditiveSumMetric } from './dac-lookup.ts';
import { ENTITY_FIELD_MAPPINGS_BY_NODE_TYPE } from './entity-field-mappings.ts';
import { classicEntityToSmartscape, lookupByDimRef, entityScope } from './entity-mappings.ts';
import { lookupEolForClassicKey } from './eol-lookup.ts';
import { isMetricCarrier, isKnownNonCarrier } from './metric-dim-carriers.ts';
import { CANONICAL_TAG_KEYS, canonicalTagKey } from './tag-key-casing.ts';
import { codeMask, commentMask, timeseriesCommands, topLevelBy } from './dql-command.ts';
import { metricBase } from './live-metrics.ts';
import { rewriteEntityIdPins } from './entity-id-pins.ts';
import { findEdgesBetween } from './smartscape-edges.ts';
import {
  type DetectedRecipe,
  type LookupResult,
  type MappingEntry,
  type RecipeIndex,
  lookupClassicKey,
} from './recipe-lookup.ts';

export interface Transform {
  kind: 'metric-key' | 'entity-dim' | 'recipe-applied' | 'composite-formula' | 'classic-selector' | 'aggregation-corrected';
  before: string;
  after: string;
  detail?: string;
}

export interface Warning {
  kind:
    | 'unknown-metric'
    | 'mapped-no-recipe'
    | 'composite-formula-needed'
    | 'classic-entity-selector'
    | 'classic-selector-note'
    | 'entity-relationship-traversal'
    | 'unmapped-entity-type'
    | 'entity-not-planned'
    | 'entity-name-attr'
    | 'classic-id-literal'
    | 'entity-id-unresolved'
    | 'recipe-aggregation-mismatch'
    | 'verdict-not-exact'
    | 'dim-variant-override'
    | 'custom-device-disambiguated'
    | 'credential-collapsed'
    | 'metric-streams-blocked'
    | 'dim-not-carried'
    | 'aggregation-mismatch'
    | 'non-aws-entity'
    | 'end-of-life-service'
    // A migrated alert whose split carries no entity: it fires attached to nothing.
    | 'alert-unbound'
    // The entity was added to an alert's split and that split it per resource
    // (or there was no data to prove it didn't): the threshold needs a look.
    | 'alert-per-entity';
  text: string;
  /** Pointer to the relevant dt-migration reference (if any). */
  reference?: string;
  /** The matched substring. */
  match?: string;
}

/**
 * Warning kinds that mean "couldn't produce correct DQL" — the panel has no
 * new-connection equivalent or needs manual work. Every OTHER warning kind is
 * an advisory/verify-me caveat on output that DOES run (the conversion
 * happened: metric swapped, entity disambiguated, account joined, recipe
 * applied). scan-dashboards uses this to report `converted (clean + soft)` vs
 * `blocked` instead of conflating both under "not clean".
 */
export const BLOCKING_WARNING_KINDS: ReadonlySet<Warning['kind']> = new Set([
  'unmapped-entity-type',
  'unknown-metric',
  'metric-streams-blocked',
  'composite-formula-needed',
  'classic-entity-selector',
  'entity-relationship-traversal',
  'classic-id-literal',
  // A pin by classic entity id we could not resolve to an ARN: converting the
  // dimension around it yields a filter that can never match.
  'entity-id-unresolved',
]);

/** True when a warning means the query can't be auto-converted (vs a verify-me caveat). */
export function isBlockingWarning(kind: Warning['kind']): boolean {
  return BLOCKING_WARNING_KINDS.has(kind);
}

/**
 * Record that a non-AWS entity (APM/infra/K8s/Azure) was left UNTOUCHED. Emitted
 * once per distinct type. Non-blocking: leaving it classic is the correct
 * outcome for an AWS-only migration, not a failure — these entities migrate
 * with the general classic→Grail tooling and are not decommissioned by the
 * cloud-integration migration.
 */
function noteNonAwsEntity(warnings: Warning[], entityType: string): void {
  const match = `dt.entity.${entityType}`;
  if (warnings.some((w) => w.kind === 'non-aws-entity' && w.match === match)) return;
  warnings.push({
    kind: 'non-aws-entity',
    text:
      `${match} is a non-AWS entity (APM / infrastructure / Kubernetes / Azure) — left unchanged. ` +
      `It's out of scope for the AWS cloud-integration migration and isn't decommissioned by it; ` +
      `migrate it with the general classic→Grail tooling.`,
    match,
  });
}

export interface RewriteResult {
  original: string;
  rewritten: string;
  transforms: Transform[];
  warnings: Warning[];
}

const SKILL_REFS = {
  massData: 'dt-migration/references/mass-data-filtering-strategy.md',
  dqlFunctions: 'dt-migration/references/dql-function-migration.md',
  typeMappings: 'dt-migration/references/type-mappings.md',
  relationships: 'dt-migration/references/relationship-mappings.md',
  specialCases: 'dt-migration/references/special-cases.md',
};

/**
 * Build the classic-key regex. We match builtin keys both bare and
 * backtick-quoted, and only when they appear inside an aggregation call so
 * we don't false-match documentation strings.
 */
// Capture the entire `agg(metric)` or `agg(metric,` shape. Matches every
// classic AWS metric-key prefix surfaced by the dt-migration skill's
// [classic-detection-patterns.md §1]:
//   - `dt.cloud.aws.*`       — classic built-in (Grail)
//   - `builtin:cloud.aws.*`  — classic built-in (Cassandra-era selector)
//   - `ext:cloud.aws.*`      — classic non-built-in (Cassandra-era selector)
//   - bare `cloud.aws.<service>.<snake_case_metric>` — classic non-built-in
//     (Grail). REQUIRES disambiguation: the new connection emits keys in the
//     shape `cloud.aws.<Service>.<PascalCase>.By.<Dim>`; we reject those
//     inside the replace handler by spotting `.By.<UpperFirst>`.
//
// The trailing char determines how we replace:
//   - `)` → metric is the only arg; we can wrap the whole call freely
//   - `,` → metric has extra args (e.g. filter); only swap the metric, keep
//           the original agg, and flag if the recipe disagrees
//
// Negative lookbehind `(?<!`)` keeps us from matching inside backtick-quoted
// column refs like `\`avg(dt.cloud.aws.rds.cpu.usage)\``. Rewriting metric
// keys inside those produces nested backticks and a parse error. The orphan
// pattern below catches and warns about those separately.
//
// The bare metric segment may also start with a DIGIT — `cloud.aws.apigateway.
// 5xxerror_sum`. Requiring a letter there made those keys invisible: no swap
// and no warning, so an API Gateway 5XX alert went to review still classic
// (found by a reviewer, 2026-10-08). Digit-led names are lowercase snake only,
// and may not run into a word character, so the new-form `5XXError.By.ApiName`
// is never mistaken for one.
//
// DQL also takes a space before the parenthesis: `sum (cloud.aws.applicationelb.
// http_code_elb_5xx_count_sum)` (BTN - ELB 5XX errors, alert batch-29 prepare,
// 2026-11-09) went to review classic and marked clean.
/** A classic key whose name states a statistic other than sum (`…_average`, `…_maximum_by_…`). */
const CLASSIC_NON_SUM_STAT = /_(?:average|avg|maximum|max|minimum|min)$/;

const CLASSIC_KEY_PATTERN =
  /(?<!`)\b(avg|sum|max|min|count|percentile|median)\s*\(\s*`?((?:builtin:cloud\.aws|dt\.cloud\.aws|ext:cloud\.aws)\.[\w.:]+|cloud\.aws\.[a-z0-9_]+\.(?:[a-z][\w]*|[0-9][a-z0-9_]*(?!\w)))`?\s*([,)])/g;

/**
 * True when a metric key matches the new-connection shape
 * `cloud.<provider>.<Service>.<PascalCase>.By.<Dim>`. Used to reject
 * accidental matches when `CLASSIC_KEY_PATTERN`'s bare `cloud.aws.*`
 * branch picks up a new-form key the skill calls "new connection".
 */
function isNewConnectionShape(key: string): boolean {
  return /\.By\.[A-Z][a-zA-Z0-9]*/.test(key);
}

/**
 * AWS Metric Streams key shape: `cloud.aws.<service>.<camelCaseMetric>By<Dim1><Dim2>…`
 * — a camelCase metric (lowercase start, no underscores, no `.By.`) followed by
 * `By` and 2+ concatenated PascalCase dimensions (e.g.
 * `cpuUserByAccountIdBrokerIDClusterNameRegion`). The 2+-dim requirement (`By`
 * then a word then another capital) distinguishes Metric Streams from a classic
 * v2 single-dim suffix like `…ByRole`. Verified on nic55601: all 54 corpus
 * matches are multi-dim Metric Streams (kafka/amazonmq), zero single-dim.
 */
const METRIC_STREAMS_KEY_RE =
  /^(?:dt\.)?cloud\.aws\.[a-z0-9_]+\.[a-z][a-zA-Z0-9]*By[A-Z][a-z0-9]*[A-Z][a-zA-Z0-9]*$/;

// Backtick-quoted column reference that LOOKS like an agg(metric) expression.
// These are downstream references to a column emitted by an earlier
// `timeseries avg(metric)` clause — the column inherits the agg-call string
// as its name. After we swap the metric key in the timeseries call, the
// column name changes and these references go stale; warn the user.
const BACKTICK_COLUMN_REF_PATTERN =
  /`(avg|sum|max|min|count|percentile|median)\(\s*((?:builtin:cloud\.aws|dt\.cloud\.aws|ext:cloud\.aws)\.[\w.:]+|cloud\.aws\.[a-z0-9_]+\.(?:[a-z][\w]*|[0-9][a-z0-9_]*(?!\w)))\s*\)`/g;

const ENTITY_DIM_PATTERN =
  /`?\bdt\.entity\.([\w:]+)`?/g;

const CLASSIC_ENTITY_SELECTOR_PATTERN = /\bclassicEntitySelector\s*\(/g;
const ENTITY_ID_LITERAL_PATTERN = /"(EC2_INSTANCE|HOST|SERVICE|PROCESS_GROUP|PROCESS|CONTAINER|AWS_LAMBDA_FUNCTION|DYNAMO_DB_TABLE|AWS_APPLICATION_LOAD_BALANCER|AWS_NETWORK_LOAD_BALANCER)-[A-F0-9]+"/g;

/**
 * Apply a recipe to an aggregation call. Returns the new aggregation call
 * (with the metric key swapped, possibly the agg fn changed, possibly
 * wrapped in a multiplier/divider).
 */
function applyRecipe(
  userAgg: string,
  newDtMetricKey: string,
  recipe: DetectedRecipe
): { call: string; warnings: Warning[]; transforms: Transform[] } {
  const warnings: Warning[] = [];
  const transforms: Transform[] = [];

  // `count(metric)` semantically counts non-null occurrences, not "the
  // recipe's aggregation of metric". Preserve user intent rather than
  // silently swapping to recipe.newAggregation.
  // `count` counts non-null occurrences, not "the recipe's aggregation of
  // metric". `percentile`/`median` take their OWN positional parameters, so
  // swapping the function while keeping those args yields invalid DQL
  // (`avg(metric, 95)`). Preserve user intent for all three.
  const preserveUserAgg = userAgg === 'count' || userAgg === 'percentile' || userAgg === 'median';
  const effectiveNewAgg = preserveUserAgg ? userAgg : recipe.newAggregation;

  // If the user's aggregation differs from recipe.classicAggregation, warn —
  // we still respect user intent and DON'T silently swap to recipe's classic
  // agg. The recipe assumed the user would use classicAggregation.
  if (!preserveUserAgg && userAgg !== recipe.classicAggregation && (userAgg === 'avg' || userAgg === 'sum')) {
    warnings.push({
      kind: 'recipe-aggregation-mismatch',
      text:
        `User wrote ${userAgg}() but recipe is calibrated for classic ${recipe.classicAggregation}(). ` +
        `Output may be inaccurate; verify by running both classic and rewritten queries side by side.`,
      reference: SKILL_REFS.dqlFunctions,
    });
  }

  if (!preserveUserAgg && recipe.verdict !== 'exact-fit' && recipe.verdict !== 'good-fit') {
    warnings.push({
      kind: 'verdict-not-exact',
      text:
        `Recipe verdict is "${recipe.verdict}" (r=${recipe.pearsonR ?? '?'}, residualSmape=${recipe.residualSmape ?? '?'}). ` +
        `Treat the rewritten query as best-effort — values may differ moment-to-moment.`,
    });
  }

  const call = `${effectiveNewAgg}(\`${newDtMetricKey}\`)`;

  // DQL rejects arithmetic inside the timeseries aggregation slot
  // ("The parameter has to be a metric-based timeseries aggregation").
  // We therefore emit the metric swap as a clean call and surface the
  // recipe's per_second / scale math as a warning describing the
  // pipeline step the consumer should append after the timeseries clause.
  const needsPerSecond = !preserveUserAgg && recipe.newAggregationMode === 'per_second';
  const needsScale = !preserveUserAgg && recipe.scale !== null && Math.abs(recipe.scale - 1) > 0.02;
  if (needsPerSecond || needsScale) {
    const example =
      needsPerSecond && needsScale
        ? `<var>[] / 300 * ${recipe.scale}`
        : needsPerSecond
        ? '<var>[] / 300'
        : `<var>[] * ${recipe.scale}`;
    const parts: string[] = [];
    if (needsPerSecond) parts.push('divide by bucket-interval seconds');
    if (needsScale) parts.push(`multiply by scale ${recipe.scale}`);
    warnings.push({
      kind: 'recipe-aggregation-mismatch',
      text:
        `Recipe needs post-aggregation math: ${parts.join(' AND ')}. DQL doesn't allow arithmetic in ` +
        `the timeseries aggregation slot, so append this as a pipeline step (replace <var> with the ` +
        `variable name from your timeseries clause; 300 = seconds for interval:5m — adjust if your ` +
        `bucket size differs):\n    | fieldsAdd <var> = ${example}`,
      reference: SKILL_REFS.dqlFunctions,
    });
    transforms.push({
      kind: 'recipe-applied',
      before: '(metric-only swap)',
      after: `| fieldsAdd <var> = ${example}`,
      detail: 'recipe math captured as post-processing step — DQL aggregation slot is metric-only',
    });
  }

  return { call, warnings, transforms };
}

export function rewriteDql(input: string, index: RecipeIndex): RewriteResult {
  const transforms: Transform[] = [];
  /**
   * Metric Streams keys converted to their polled twin this pass. The polled
   * metric names its dimensions differently (push `cluster_name` vs polled
   * `Cluster_Name`), so the rename has to happen AFTER the key swap, once we
   * know which metric won — see the pass near the end of this function.
   */
  const streamsConversions: Array<{ classicKey: string; newKey: string; dimRenames: Map<string, string>; series: number }> = [];
  const warnings: Warning[] = [];
  const original = input;

  // Pass 0.5: credential-lookup-chain rewrite. Runs BEFORE the not-planned
  // bailout so the canonical `custom_device → accessible_by[aws_credentials]
  // → lookup aws_credentials for account name` idiom gets converted to the
  // Smartscape `smartscapeNodes <TYPE>` form instead of bailing. The metric's
  // service disambiguates the otherwise-ambiguous custom_device to a concrete
  // Smartscape node type. If the idiom isn't present or the service can't be
  // resolved, this is a no-op and the bailout below still fires.
  input = rewriteCredentialLookupChain(input, transforms, warnings);

  // Pass 0.6: the fieldsAdd-form of the same credential→account resolution
  // (`entityAttr(custom_device,"accessible_by")[aws_credentials]` →
  // `entityName(...)`). Collapsed to the same resource→AWS_ACCOUNT join, since
  // there's no resource→AWS_ACCOUNT edge to traverse.
  input = rewriteCredentialFieldsAdd(input, transforms, warnings);

  // Pass 0.7: the credential→account-id LOOKUP-JOIN idiom — the resource is on
  // the main stream and a `lookup [fetch dt.entity.aws_credentials … awsAccountId]`
  // pulls the account id onto each row. Smartscape carries `aws.account.id` on
  // the resource node directly, so the whole extract+lookup scaffold collapses
  // to that field (custom_device → smartscapeNodes is handled by Pass 1.55).
  input = rewriteCredentialAccountLookup(input, transforms, warnings);

  // Pass 0.8: the metric-LESS custom_device list idiom (dashboard variables /
  // region pickers). With no metric key there's no service to disambiguate
  // custom_device to one node type, so query ALL AWS nodes via smartscapeNodes
  // "AWS*" and read tags/region as native fields.
  input = rewriteCustomDeviceTopologyList(input, transforms, warnings);

  // Pre-pass: bail out if the query contains a `lookup [fetch
  // dt.entity.<not-planned-type>]` chain (e.g. `custom_device`,
  // `host_group`, `process_group`). The lookup's output prefixes downstream
  // column references back to classic relationship arrays, and Smartscape's
  // `references[…]` only works on entity records — not on prefixed lookup
  // output. Translating partially produces invalid DQL (the AAP_JET case:
  // `device.references[…]` raised FIELD_DOES_NOT_EXIST). Classic DQL still
  // runs on the new platform, so leaving the query verbatim is correct —
  // the user gets the same behavior they had before, plus a clear warning
  // that the chain needs manual redesign.
  const notPlannedLookup = findNotPlannedLookupSource(input);
  if (notPlannedLookup) {
    warnings.push({
      kind: 'unmapped-entity-type',
      text:
        `Query has a not-planned-type \`lookup [fetch dt.entity.${notPlannedLookup}]\` subquery. ` +
        `The lookup emits classic relationship arrays under its \`prefix:\` and Smartscape's ` +
        `\`references[…]\` only works on entity records, so this chain can't be auto-translated ` +
        `without producing invalid DQL. Leaving the entire query in classic form — manual redesign ` +
        `required (typically: replace the lookup with a direct \`smartscapeNodes <TYPE>\` join, ` +
        `then re-run the rewriter).`,
      reference: SKILL_REFS.specialCases,
    });
    return { original, rewritten: original, transforms, warnings };
  }

  // Pass 1: replace metric keys inside aggregation calls + apply recipe.
  // Records classic→new key swaps so Pass 1.4 can fix self-referential
  // backtick column refs (the auto-generated `agg(key)` column name).
  const metricKeySwaps = new Map<string, string>();
  let rewritten = input.replace(
    CLASSIC_KEY_PATTERN,
    (full: string, userAgg: string, classicKey: string, trailing: string, offset: number) => {
      // The bare-`cloud.aws.*` branch of the pattern can also match
      // new-connection keys; disambiguate by rejecting any key whose shape
      // is `cloud.aws.<Service>.<PascalCase>.By.<Dim>`.
      if (isNewConnectionShape(classicKey)) return full;

      // EOL check: if the metric's service has been announced end-of-life,
      // surface that prominently. Two sources, in order:
      //   1. Slug-based lookup against end-of-life-services.json — gives the
      //      precise EOL date + announcement URL.
      //   2. DAC entry's `endOfLife` flag — broader catch (4,168 entries) but
      //      only a boolean. Use it as a fallback when (1) misses.
      // Don't block the rewrite — the user may still want the translation,
      // but they should know they may be migrating away from a retiring
      // service.
      const eol = lookupEolForClassicKey(classicKey);
      if (eol) {
        warnings.push({
          kind: 'end-of-life-service',
          text:
            `Metric ${classicKey} references ${eol.resourceType}, which is end-of-life as of ${eol.endOfLifeDate}. ` +
            `Consider whether migrating this metric is worth the effort. Announcement: ${eol.announcementUrl}`,
          reference: 'dt-migration/references/end-of-life-services.json',
          match: classicKey,
        });
      } else if (index.dac) {
        const dacHit = lookupInDac(index.dac, classicKey);
        if (dacHit?.endOfLife) {
          warnings.push({
            kind: 'end-of-life-service',
            text:
              `Metric ${classicKey} (${dacHit.cloudwatchNamespace} ${dacHit.cloudwatchMetricName}) is marked ` +
              `end-of-life by the DAC mapping. Confirm the EOL date with AWS and consider whether migrating is worth the effort.`,
            reference: 'dt-migration/references/dac-aws-to-2ndgen-metrics.json',
            match: classicKey,
          });
        }
      }

      const lookup: LookupResult = lookupClassicKey(index, classicKey);
      if (lookup.kind === 'unknown') {
        // AWS Metric Streams keys (camelCase metric + concatenated PascalCase
        // dims, e.g. cloud.aws.kafka.cpuUserByAccountIdBrokerIDClusterNameRegion).
        //
        // The new connection has no PUSH ingest, which we used to read as "no
        // equivalent". That was wrong: it POLLS many of the same CloudWatch
        // metrics, and most of these keys have a polled twin already flowing
        // (47 of 63 on nic55601, 27 of 45 on sfz80352). Try that first and only
        // block when the tenant has no such metric. See metric-streams.ts for
        // the measured parity and the dimension-rename trap.
        if (METRIC_STREAMS_KEY_RE.test(classicKey)) {
          const pull = index.streamsPull ? findPullEquivalent(classicKey, index.streamsPull) : null;
          if (pull) {
            streamsConversions.push({ classicKey, ...pull });
            transforms.push({
              kind: 'metric-key',
              before: classicKey,
              after: pull.newKey,
              detail:
                `Metric Streams (push) -> polled equivalent on this tenant (${pull.series} series). ` +
                `Same CloudWatch metric, different ingest.`,
            });
            return full.replace(classicKey, pull.newKey);
          }
          warnings.push({
            kind: 'metric-streams-blocked',
            text:
              `AWS Metric Streams metric: ${classicKey}. The new AWS connection does not (yet) ` +
              `support Metric Streams, so this key has no equivalent and the tile cannot be ` +
              `migrated. Flag the account as "migration-blocked (Metric Streams)"; classic ` +
              `polling metrics on the same account still migrate.`,
            reference: SKILL_REFS.specialCases,
            match: classicKey,
          });
          return full;
        }
        warnings.push({
          kind: 'unknown-metric',
          text: `Classic metric key not in mapping: ${classicKey}. Leaving unchanged.`,
          match: classicKey,
        });
        return full;
      }
      if (lookup.kind === 'composite') {
        const components = lookup.formula.components
          .map((c) => `${c.role}=\`${c.newDtMetricKey}\`(${c.newAggregation})`)
          .join(', ');
        warnings.push({
          kind: 'composite-formula-needed',
          text:
            `Classic metric ${classicKey} has no scalar recipe — it's computed from a formula:\n` +
            `    formula: ${lookup.formula.formula}\n` +
            `    components: ${components}\n` +
            (lookup.formula.verified === false
              ? '    NOTE: formula is UNVERIFIED — empirical test on a real tenant did not match. Hand-validate before using.\n'
              : '') +
            `Manual rewrite required.`,
          reference: 'mappings/manual_recipes.json',
          match: classicKey,
        });
        return full;
      }
      if (lookup.kind === 'mapped-no-recipe') {
        const newKey = lookup.entry.newDtMetricKey;
        // The live-metric inventory repaired an empty dim variant: surface it
        // as its own warning so the dim swap (and the inventory-incompleteness
        // caveat) isn't buried in the generic mapped-no-recipe note.
        if (lookup.dimOverride) {
          const o = lookup.dimOverride;
          warnings.push({
            kind: 'dim-variant-override',
            text:
              `Dimension-variant override: ${o.from} has no live series on this tenant; ` +
              `using ${o.to} (${o.count} series) instead. The inventory only sees currently-` +
              `collected metrics — if ${o.from} is the intended grain but simply not collected ` +
              `here, revert this swap.`,
            match: classicKey,
          });
        }
        // We know the new key (the DAC or our enriched mapping told us) but
        // have no verified recipe. Swap the metric key, preserve the user's
        // aggregation, and warn so they can spot-check.
        if (!newKey) {
          warnings.push({
            kind: 'mapped-no-recipe',
            text:
              `Classic metric ${classicKey} is mapped but has no new key — leaving unchanged.` +
              (lookup.entry.notes ? ` (${lookup.entry.notes})` : ''),
            match: classicKey,
          });
          return full;
        }
        warnings.push({
          kind: 'mapped-no-recipe',
          text:
            `Classic metric ${classicKey} → ${newKey}. Swapped the metric key only; the ` +
            `aggregation/scale wasn't verified by a detected recipe — spot-check values vs the classic side.` +
            (lookup.entry.notes ? ` (${lookup.entry.notes})` : ''),
          match: classicKey,
        });
        // Counter aggregation: the DAC records each new metric's CloudWatch
        // statistic. A `Sum` metric (additive counter) aggregated with
        // avg()/max() under-reports — often by 100s× — because the classic
        // metric was a rolled-up interval count while the new key is a raw Sum
        // series. For metrics that are unambiguously additive counters
        // (requests, invocations, errors, bytes, ops, consumed capacity) we
        // auto-correct the aggregation to sum(). For the gauge-like exceptions
        // the DAC also labels `Sum` (concurrency, provisioned capacity, host
        // counts, status checks) avg() is correct — leave those and just warn.
        // Only the plain `agg(key)` form is auto-flipped; the
        // `agg(key, filter:…)` form is left as-is and warned. Nor when the
        // classic key names another statistic (`get_records_success_average`):
        // classic averaged, and avg() of the new key reproduced it on 150 of 151
        // Lower and 88 of 88 Prod streams (2026-11-17).
        let effAgg = userAgg;
        if (index.dac && userAgg !== 'sum' && userAgg !== 'count' && !CLASSIC_NON_SUM_STAT.test(classicKey.split('_by_')[0]!)) {
          const stat = cloudwatchStatisticForNewKey(index.dac, newKey);
          if (stat === 'Sum') {
            if (trailing === ')' && isAdditiveSumMetric(newKey)) {
              effAgg = 'sum';
            } else {
              warnings.push({
                kind: 'aggregation-mismatch',
                text:
                  `${newKey} is a CloudWatch Sum-statistic metric, but this tile aggregates with ` +
                  `${userAgg}(). For an additive counter ${userAgg}() under-reports — use sum(). If it's ` +
                  `a level/gauge (concurrent executions, provisioned capacity, host count), ${userAgg}() ` +
                  `is correct — leave as is. Verify against the classic side.`,
                match: classicKey,
              });
            }
          }
        }
        const aggCorrected = effAgg !== userAgg;
        const swapOnly = trailing === ','
          ? `${userAgg}(\`${newKey}\`,`
          : `${effAgg}(\`${newKey}\`)`;
        // Record the auto-generated column-name swap so Pass 1.4 can fix
        // downstream backtick refs (only for the plain `agg(key)` form, not
        // the `agg(key, filter:…)` form which isn't a column name). The KEY is
        // the ORIGINAL `userAgg(classicKey)` column name; the VALUE carries the
        // (possibly flipped) effective aggregation so refs realign correctly.
        if (trailing === ')') {
          metricKeySwaps.set(`${userAgg}(${classicKey})`, `${effAgg}(${newKey})`);
        }
        transforms.push({
          kind: aggCorrected ? 'aggregation-corrected' : 'metric-key',
          before: `${userAgg}(${classicKey}${trailing === ',' ? ',' : ')'}`,
          after: swapOnly,
          detail: aggCorrected
            ? `aggregation auto-corrected ${userAgg}()→sum() — ${newKey} is a CloudWatch Sum-statistic additive counter`
            : 'metric-only swap (no verified recipe — agg preserved as user wrote it)',
        });
        return swapOnly;
      }
      // Recipe path
      const { entry, recipe } = lookup;
      const newKey = entry.newDtMetricKey!;

      // Trailing `,` means metric has extra args (filter:{...}). Wrapping
      // (per_second / scale) doesn't compose cleanly with that shape — fall
      // back to a metric-only swap and flag if the recipe wanted more.
      if (trailing === ',') {
        if (recipe.newAggregationMode === 'per_second' ||
            (recipe.scale !== null && Math.abs(recipe.scale - 1) > 0.02)) {
          warnings.push({
            kind: 'recipe-aggregation-mismatch',
            text:
              `Metric ${classicKey} has filter args inside the aggregation, but the recipe needs ` +
              `mode=${recipe.newAggregationMode} scale=${recipe.scale}. The output swaps only the ` +
              `metric key — apply the per_second division and/or scale factor manually.`,
          });
        }
        // Only swap the aggregation FUNCTION when the trailing args are a named
        // `filter:{…}` block (which composes with any aggregation). Positional
        // args belong to the user's own function — `percentile(m, 95)` becoming
        // `avg(m, 95)` is invalid DQL. Reviewers hit exactly this on EZE/EA EKS
        // ("converting percentile() to avg() but keeping the percentile
        // parameters, breaking the query").
        const restArgs = input.slice(offset + full.length);
        const argsAreNamedFilter = /^\s*filter\s*:/.test(restArgs);
        const aggForArgs = argsAreNamedFilter ? recipe.newAggregation : userAgg;
        if (!argsAreNamedFilter && recipe.newAggregation !== userAgg) {
          warnings.push({
            kind: 'recipe-aggregation-mismatch',
            text:
              `Recipe maps ${userAgg}() → ${recipe.newAggregation}() for ${classicKey}, but this call passes ` +
              `positional arguments that belong to ${userAgg}() — the aggregation was PRESERVED to keep the ` +
              `query valid. Verify the values against the classic side.`,
            match: classicKey,
          });
        }
        const swapOnly = `${aggForArgs}(\`${newKey}\`,`;
        transforms.push({
          kind: 'metric-key',
          before: `${userAgg}(${classicKey},`,
          after: swapOnly,
          detail: `metric-only swap (${argsAreNamedFilter ? 'filter args' : 'positional args — agg preserved'}); recipe ${recipe.classicAggregation}/${recipe.newAggregation}`,
        });
        return swapOnly;
      }

      // Normal path — simple aggregation, can wrap freely.
      const r = applyRecipe(userAgg, newKey, recipe);
      // Column-name swap for Pass 1.4 (strip inner backticks: DQL names the
      // column after the source expr without them).
      metricKeySwaps.set(`${userAgg}(${classicKey})`, r.call.replace(/`/g, ''));
      transforms.push({
        kind: 'metric-key',
        before: `${userAgg}(${classicKey})`,
        after: r.call,
        detail: `recipe ${recipe.classicAggregation}/${recipe.newAggregation}` +
          (recipe.newAggregationMode === 'per_second' ? '/sec' : '') +
          ` scale=${recipe.scale} verdict=${recipe.verdict}`,
      });
      transforms.push(...r.transforms);
      warnings.push(...r.warnings);
      return r.call;
    }
  );

  // Pass 1.4: fix backtick-quoted column references that name an earlier
  // `timeseries agg(metric)` output column. When Pass 1 swaps the metric key,
  // that auto-generated column name changes too (`avg(<classic>)` →
  // `avg(<new>)`), so any downstream `\`avg(<classic>)\`` ref goes stale and
  // raises FIELD_DOES_NOT_EXIST. For every swap Pass 1 recorded, rewrite the
  // matching backtick ref in place. Verified on tenant: the new column name
  // is `agg(<newKey>)` with NO inner backticks even when the timeseries
  // clause wrote `agg(\`<newKey>\`)`.
  for (const [oldCol, newCol] of metricKeySwaps) {
    if (oldCol === newCol) continue;
    const ref = '`' + oldCol + '`';
    if (rewritten.includes(ref)) {
      rewritten = rewritten.split(ref).join('`' + newCol + '`');
      transforms.push({
        kind: 'metric-key',
        before: ref,
        after: '`' + newCol + '`',
        detail: 'backtick column reference realigned to the swapped timeseries output column',
      });
    }
  }
  // Anything still matching the backtick-agg-of-classic-key shape wasn't
  // covered by a recorded swap (e.g. an aliased timeseries column, or a key
  // we left unchanged) — warn so the user can realign it by hand.
  BACKTICK_COLUMN_REF_PATTERN.lastIndex = 0;
  let bm: RegExpExecArray | null;
  while ((bm = BACKTICK_COLUMN_REF_PATTERN.exec(rewritten)) !== null) {
    warnings.push({
      kind: 'recipe-aggregation-mismatch',
      text:
        `Backtick column reference \`${bm[1]}(${bm[2]})\` references a column emitted by an earlier ` +
        `timeseries call. After the metric-key swap that column's name changes, so this reference will ` +
        `return null. Fix: alias the timeseries output (e.g. \`val = avg(...)\`) and rename the reference.`,
      reference: SKILL_REFS.dqlFunctions,
      match: bm[0],
    });
  }

  // Pass 1.5: rewrite `in(<classic_or_new_dim>, classicEntitySelector("..."))`
  // into a translated filter clause. Run before the dt.entity.* sweep so we
  // can use the original classic dim to determine which smartscape dim
  // applies. Both forms are matched: pre-pass-2 (with `dt.entity.X`) and the
  // already-renamed form (`dt.smartscape.X`).
  // The mzName() → enriched-tag rewrite produces a filter on `aws.tags.*`, which
  // are dimensions of the NEW connection's metrics. If Pass 1 could not map this
  // query's metric key, the query still reads a CLASSIC metric — and a classic
  // metric carries no `aws.tags.*` dimension, so the filter would match nothing
  // and silently collapse the alert's scope to zero. (Verified: the classic
  // kafka key returns data unfiltered and nothing with the tag filter applied.)
  // Withhold the zone index in that case so mzName() stays untranslated and the
  // panel keeps blocking, which is the honest outcome.
  const metricUnmapped = warnings.some((w) => w.kind === 'unknown-metric' || w.kind === 'metric-streams-blocked');
  rewritten = rewriteClassicSelectorIns(
    rewritten,
    transforms,
    warnings,
    // Present (even empty) = zone translation allowed: zone NAMES decode without
    // a discovery run (mz-name.ts); the downloaded rules only back up names
    // outside the convention.
    metricUnmapped ? undefined : (index.mzTags ?? new Map())
  );

  // Pass 1.52: classic entity-id PINS → a filter on the metric's `aws.arn`.
  // Classic ids and Smartscape ids are different id spaces, so converting the
  // dimension around `== "CUSTOM_DEVICE-…"` yields a comparison that can never
  // match. Only when the metric key was swapped: classic series carry no aws.arn.
  // See entity-id-pins.ts / entity-arns.ts for the evidence.
  if (!metricUnmapped && (transforms.some((t) => t.kind === 'metric-key') || NEW_KEY_RE.test(rewritten))) {
    rewritten = rewriteEntityIdPins(rewritten, index.entityArns, transforms, warnings);
  }

  // Pass 1.53: metric dimensions whose real name has a SPACE (MSK: `Broker ID`).
  rewritten = rewriteSpacedMetricDims(rewritten, transforms);

  // Pass 1.55: disambiguate classic `dt.entity.custom_device` to a real
  // Smartscape node type. Custom_device is "not planned" in Smartscape, but in
  // practice classic AWS dashboards use it as a generic wrapper around services
  // (Lambda, DynamoDB, ECS, …) that DO have node types. The query's metric key
  // (`cloud.aws.<service>.…`) — or an explicit `entity.type == "cloud:aws:X"`
  // filter — names the service, which the empirical bridge
  // (aws-service-node-types.ts) maps to the node type. `fetch` becomes
  // `smartscapeNodes <TYPE>`; bare references become `dt.smartscape.<type>`.
  const fetchContext: FetchContext = { sourceSmartscapeType: null, didRewriteFetch: false };
  rewritten = rewriteCustomDeviceViaService(rewritten, transforms, warnings, fetchContext);

  // Pass 1.6: `fetch dt.entity.X` → `smartscapeNodes <TYPE>`. Must come
  // before the relationship-bracket pass so we know the source type for
  // edge validation.
  rewritten = rewriteFetchEntity(rewritten, transforms, warnings, fetchContext);

  // Pass 1.7: rewrite classic relationship-bracket projections like
  // `belongs_to[dt.entity.host]` into `references[belongs_to.host]`. Use
  // fetchContext.sourceSmartscapeType (when known) to validate the edge
  // against smartscape-edges.ts and substitute the correct edge if the
  // classic name doesn't match the actual edge for the source-target pair.
  rewritten = rewriteRelationshipBrackets(rewritten, transforms, warnings, fetchContext);

  // Pass 1.56: an RDS-INSTANCE binding needs the instance-grain metric variant.
  rewritten = alignRdsMetricGrain(rewritten, transforms, warnings, index);

  // Pass 1.565: pinned ARNs name the grain (cluster vs instance) — follow them.
  rewritten = alignGrainToPinnedArns(rewritten, transforms, warnings, index);

  // Pass 1.57: prefer the variant of the same metric that covers the resources.
  rewritten = alignMetricCoverage(rewritten, transforms, warnings, index);

  // Pass 2: replace dt.entity.<type> with dt.smartscape.<...>.
  // Skip dim swaps inside `lookup [fetch dt.entity.<not-planned-type>]`
  // subqueries — the entire subquery is classic-only and a partial rewrite
  // (smartscape dim inside a classic-fetch subquery) produces invalid DQL.
  const pass2NonSmartscapeRegions = findNonSmartscapeLookupRegions(rewritten);
  // A classicEntitySelector pass 1.5 could not translate stays classic — so
  // must the dimension handed to it.
  const pass2SelectorRegions = findSurvivingSelectorRegions(rewritten);
  const pass2Comments = commentMask(rewritten);
  rewritten = rewritten.replace(ENTITY_DIM_PATTERN, (full, entityType: string, offset: number) => {
    if (isInsideRegion(offset, pass2NonSmartscapeRegions)) return full;
    if (isInsideRegion(offset, pass2SelectorRegions)) return full;
    // Only rewrite AWS entities. Non-AWS (APM/infra/K8s/Azure) are left classic.
    if (entityScope(entityType) === 'non-aws') {
      noteNonAwsEntity(warnings, entityType);
      return full;
    }
    const mapping = lookupByDimRef(full);
    // A type named only in a comment is not used. Alerts keep the classic
    // config as a `/*CLASSIC ALERT CONFIG …*/` block whose dimensionKey names
    // types like dt.entity.cloud:aws:rds:dbinstance; that alone blocked 5 lower
    // alerts whose query uses dt.entity.custom_device (2026-11-17).
    if (!mapping && pass2Comments[offset]) return full;
    if (!mapping) {
      warnings.push({
        kind: 'unmapped-entity-type',
        text:
          `Classic entity type dt.entity.${entityType} has no known Smartscape mapping. ` +
          `Check ${SKILL_REFS.typeMappings} for the full table or report it to dt-migration.`,
        reference: SKILL_REFS.typeMappings,
        match: full,
      });
      return full;
    }
    if (mapping.status === 'not-planned') {
      // NON-blocking: the reference is left classic and classic DQL still runs
      // on the new platform, so the tile keeps working. Blocking here labelled
      // the whole asset "manual rebuild" — `custom_device` alone accounted for
      // 129 references on sfz80352 — when in fact only this one reference needs
      // a human, and the rest of the asset converts.
      warnings.push({
        kind: 'entity-not-planned',
        text:
          `dt.entity.${entityType} has no Smartscape replacement (${mapping.notes ?? 'not planned'}). ` +
          `Left classic — it still runs. See ${SKILL_REFS.specialCases}.`,
        reference: SKILL_REFS.specialCases,
        match: full,
      });
      return full;
    }
    if (mapping.status === 'ambiguous') {
      // Multi-target mapping (e.g. cloud_application → 7 k8s workload kinds).
      // Apply the default but warn so the user can substitute the right type.
      warnings.push({
        kind: 'unmapped-entity-type',
        text:
          `dt.entity.${entityType} is ambiguous in Smartscape. ` +
          `Using default ${mapping.smartscapeNodeType}; alternatives: ` +
          `${(mapping.altSmartscapeNodeTypes ?? []).join(', ')}. ` +
          `${mapping.notes ?? ''}`,
        reference: SKILL_REFS.typeMappings,
        match: full,
      });
    }
    transforms.push({
      kind: 'entity-dim',
      before: `dt.entity.${entityType}`,
      after: mapping.smartscapeDimension,
      detail: `→ Smartscape node ${mapping.smartscapeNodeType} (source: ${mapping.source})`,
    });
    // Use backticks if the original was backticked (preserve quoting style).
    return full.startsWith('`') ? '`' + mapping.smartscapeDimension + '`' : mapping.smartscapeDimension;
  });

  // Pass 2.5: entityName(x) → getNodeName(x); entityAttr(x, "f") → getNodeField(x, "f").
  // Runs AFTER the dt.entity.* dim swap so x is already in smartscape form.
  rewritten = rewriteEntityNameAttr(rewritten, transforms);

  // Pass 2.52: a node's name read inside a timeseries → the metric's own name dimension.
  rewritten = rewriteNodeNameInTimeseries(rewritten, input, transforms);

  // Pass 2.51: `matchesPhrase(<node>.managementZones, "X")` → the matched zones' tag filters.
  rewritten = rewriteManagementZoneAttrFilters(rewritten, transforms, warnings, index.mzTags);

  // Pass 2.55: collapse the classic `splitString(toString(<tags>), "[AWS]Key:")…`
  // value-extraction idiom to a direct record read `<tags>[Key]` (tags:aws).
  rewritten = rewriteTagExtraction(rewritten, transforms);

  // Pass 2.56: region-derivation (customProperties[REGION*]) → aws.region field.
  rewritten = rewriteAwsRegionField(rewritten, transforms);

  // Pass 2.58: ARN-split (splitString(arn, ":")[3|4]) → aws.region / aws.account.id.
  rewritten = rewriteArnRegion(rewritten, transforms);

  // Pass 2.59: generic field renames (arn → aws.arn, awsVpcName → aws.vpc.id).
  // AFTER the ARN-split pass, which still needs the "arn" field.
  rewritten = rewriteAwsFieldRenames(rewritten, transforms);

  // Pass 2.56b: dt.smartscape.X.tags field-access → getNodeField(X,"tags:aws").
  // BEFORE the tag-filter pass so it can rewrite filters around the result.
  rewritten = rewriteDimTags(rewritten, transforms);

  // Pass 2.57: classic AWS tag FILTER idiom (in(tags,"[AWS]Key:val")) → tags[Key] == val.
  rewritten = rewriteAwsTagFilters(rewritten, transforms);

  // Pass 2.6: when we rewrote `fetch dt.entity.X` to `smartscapeNodes`,
  // any `entity.name` field reference inside should become bare `name`.
  if (fetchContext.didRewriteFetch) {
    rewritten = rewritten.replace(/\bentity\.name\b/g, () => {
      transforms.push({
        kind: 'entity-dim',
        before: 'entity.name',
        after: 'name',
        detail: 'smartscapeNodes uses bare `name` field instead of `entity.name`',
      });
      return 'name';
    });
  }

  // Pass 2.6b: <dt.smartscape.X>.entity.name → getNodeName(X) (any context, not
  // just restructured fetches — dominant in by-grouped timeseries tiles).
  rewritten = rewriteDimEntityName(rewritten, transforms);

  // Pass 2.72: dangling dt.smartscape.aws_account column → account.name (from
  // the credential collapse). Runs after the dim swap that created the dangler.
  rewritten = rewriteLeftoverAccountColumn(rewritten, transforms);

  // Pass 2.65: classic source-entity signal fields → Smartscape source fields.
  // Per dt-migration/references/dql-function-migration.md event-fields table:
  //   dt.source_entity.type → dt.smartscape_source.type
  //   dt.source_entity      → dt.smartscape_source.id   (the bare ID field)
  // Verified on tenant nic55601: both new fields are carried on AWS metric
  // series (`dt.smartscape_source.id` = "AWS_LAMBDA_FUNCTION-…",
  // `dt.smartscape_source.type` = "AWS_LAMBDA_FUNCTION"). Common in classic
  // `by:{dt.entity.X = dt.source_entity, dt.source_entity.type}` grouping
  // idioms — appears in ~2,300 translated queries on this tenant.
  {
    let typeCount = 0;
    rewritten = rewritten.replace(/\bdt\.source_entity\.type\b/g, () => {
      typeCount++;
      return 'dt.smartscape_source.type';
    });
    if (typeCount > 0) {
      transforms.push({
        kind: 'entity-dim',
        before: 'dt.source_entity.type',
        after: 'dt.smartscape_source.type',
        detail: 'classic source-entity type field → Smartscape source type',
      });
    }
    // An author who already set `dt.smartscape_source.id` next to the classic
    // field (`| fieldsAdd dt.source_entity = acct_id, dt.smartscape_source.id =
    // acct_id`) would get it twice: "The field `dt.smartscape_source.id` would be
    // created twice in the same command" (nic55601 2026-10-27, DynamoDB
    // AccountProvisionedWriteCapacityUtilization). Keep theirs, drop the classic one.
    rewritten = rewritten.replace(/(\|\s*fieldsAdd\b)([^|]*)/g, (seg, head: string, body: string) => {
      if (!/\bdt\.smartscape_source\.id\s*=/.test(body) || !/\bdt\.source_entity\s*=/.test(body)) return seg;
      const ASSIGN = String.raw`\bdt\.source_entity\s*=\s*[\w.\x60]+`;
      const cleaned = body.replace(new RegExp(String.raw`\s*${ASSIGN}\s*,\s*`), ' ').replace(new RegExp(String.raw`\s*,\s*${ASSIGN}`), '');
      if (cleaned === body) return seg;
      transforms.push({ kind: 'entity-dim', before: 'dt.source_entity = …', after: '(dropped)', detail: 'dt.smartscape_source.id is already assigned in the same fieldsAdd' });
      return head + cleaned;
    });

    // Bare `dt.source_entity` (the source-entity ID), not followed by a field
    // accessor we already handled. `.type` is gone by now; guard against any
    // other `.<word>` to avoid touching unknown sub-fields.
    let idCount = 0;
    rewritten = rewritten.replace(/\bdt\.source_entity\b(?!\.\w)/g, () => {
      idCount++;
      return 'dt.smartscape_source.id';
    });
    if (idCount > 0) {
      transforms.push({
        kind: 'entity-dim',
        before: 'dt.source_entity',
        after: 'dt.smartscape_source.id',
        detail: 'classic source-entity ID field → Smartscape source id',
      });
    }
  }

  // Pass 2.7: when fetch was restructured to a known Smartscape node type,
  // translate classic-only field identifiers (`awsAccountId`, `rdsEngine`)
  // to their Smartscape equivalents.
  //
  // Rules:
  //   - Skip identifiers preceded by `$` — those are dashboard variable
  //     refs, not field refs. Variables retain their declaration-time name.
  //     A warning surfaces these for the user to consider renaming by hand.
  //   - Wrap dotted Smartscape field names (e.g. `db.system`) in backticks
  //     so DQL parses them as a single identifier rather than a member-of-
  //     member access. Otherwise `lookup.db.system` becomes ambiguous.
  if (fetchContext.didRewriteFetch && fetchContext.sourceSmartscapeType) {
    const table = ENTITY_FIELD_MAPPINGS_BY_NODE_TYPE[fetchContext.sourceSmartscapeType];
    if (table) {
      for (const m of table) {
        const replacement = m.smartscapeField.includes('.')
          ? `\`${m.smartscapeField}\``
          : m.smartscapeField;
        // Negative lookbehind `(?<![$\w."])` skips `$rdsEngine` (variable ref),
        // `lookup.rdsEngine`-style accesses where the leading char is a dot —
        // those would produce an ambiguous parse after rename — and QUOTED
        // names. A quoted occurrence is a `getNodeField(x, "field")` argument,
        // where the backtick wrapping below would land INSIDE the string and
        // produce `"` + "`aws.resource.id`" + `"`; renameNodeFieldArgs handles
        // that form properly.
        const re = new RegExp(`(?<![$\\w."])${m.classicField}\\b(?!")`, 'g');
        let changed = false;
        rewritten = rewritten.replace(re, () => {
          changed = true;
          return replacement;
        });
        if (changed) {
          transforms.push({
            kind: 'entity-dim',
            before: m.classicField,
            after: replacement,
            detail: `${fetchContext.sourceSmartscapeType} field rename` +
              (m.notes ? ` (${m.notes})` : ''),
          });
        }
        // Detect surviving `$classicField` refs — the variable name didn't
        // change. Warn the user since the visual link "variable named X
        // filters field X" is now broken.
        const varRe = new RegExp(`\\$${m.classicField}\\b`, 'g');
        if (varRe.test(rewritten)) {
          warnings.push({
            kind: 'unmapped-entity-type',
            text:
              `Dashboard variable \`$${m.classicField}\` still references the classic name; the underlying ` +
              `field has been renamed to \`${m.smartscapeField}\` on ${fetchContext.sourceSmartscapeType}. ` +
              `Consider renaming the variable for clarity.`,
            reference: SKILL_REFS.typeMappings,
          });
        }
        // Also: a `lookup.<classic>` accessor would have been left alone by
        // the negative lookbehind above. Detect and warn — that field
        // probably came from a subquery that ALSO needs the new field name.
        const lookupRe = new RegExp(`lookup\\.${m.classicField}\\b`, 'g');
        if (lookupRe.test(rewritten)) {
          rewritten = rewritten.replace(lookupRe, () => `lookup.${replacement}`);
          transforms.push({
            kind: 'entity-dim',
            before: `lookup.${m.classicField}`,
            after: `lookup.${replacement}`,
            detail: `Renamed lookup accessor for ${fetchContext.sourceSmartscapeType} field`,
          });
        }
      }
    }
  }

  // Pass 2.74: rename dimensions after a Metric Streams -> polled key swap.
  //
  // The two ingest paths name the same dimension differently: push series carry
  // lowercase snake_case (`cluster_name`, `broker_id`, `consumer_group`), while
  // the polled metric uses the cased form embedded in its own key
  // (`Cluster_Name`, `Broker_ID`, `Consumer_Group`). Swapping only the key
  // leaves `by:{cluster_name}` pointing at a dimension that does not exist, and
  // the tile renders EMPTY without raising — the same silent failure mode as the
  // `tags` record below.
  //
  // A dimension the polled metric does not carry at all is NOT dropped quietly:
  // that would change what the tile groups by, so it blocks and says which one.
  if (streamsConversions.length > 0) {
    const renames = new Map<string, string>();
    for (const c of streamsConversions) for (const [k, v] of c.dimRenames) renames.set(k, v);

    for (const [lower, exact] of renames) {
      if (lower === exact) continue;
      // Bare identifier only: skip quoted names, member accesses and $variables.
      const re = new RegExp(`(?<![$\\w.\`"])${lower}(?![\\w"\`])`, 'g');
      if (!re.test(rewritten)) continue;
      re.lastIndex = 0;
      const ref = dimRef(exact); // names with spaces need backticks in DQL
      rewritten = rewritten.replace(re, ref);
      transforms.push({
        kind: 'entity-dim',
        before: lower,
        after: ref,
        detail: 'Metric Streams dimension renamed to the polled metric’s spelling',
      });
    }

    // Any push dimension still referenced that the polled metric does not carry.
    for (const c of streamsConversions) {
      const parsed = /By([A-Z][A-Za-z0-9]*)$/.exec(c.classicKey);
      if (!parsed) continue;
      const pushDims = (parsed[1]!.match(/[A-Z][a-z0-9]*(?:[A-Z](?![a-z]))*/g) ?? []).map((d) => d.toLowerCase());
      const missing = pushDims.filter(
        (d) => !c.dimRenames.has(d) && !NATIVE_DIMS.has(d) && d !== 'accountid' && d !== 'region'
      );
      const stillUsed = missing.filter((d) => new RegExp(`(?<![$\\w.\`"])${d}(?![\\w"\`])`).test(rewritten));
      if (stillUsed.length) {
        warnings.push({
          kind: 'metric-streams-blocked',
          text:
            `Converted ${c.classicKey} to the polled ${c.newKey}, but the query still groups or filters on ` +
            `${stillUsed.join(', ')}, which the polled metric does not carry (it has ${[...c.dimRenames.values()].join(', ') || 'no dimensions'}). ` +
            `Drop that dimension or pick a different grain — leaving it returns no rows.`,
          match: c.classicKey,
        });
      }
    }
  }

  // Pass 2.73: classic `contains(<tags>, "Key:value")` → tag-record key read.
  //
  // Must run BEFORE 2.75: left alone, that pass wraps these in toString() and
  // produces a filter that parses, runs, and matches nothing.
  rewritten = rewriteClassicTagSubstringFilters(rewritten, transforms);
  // Pass 2.73d: `expand x = tags | filter contains(x, "Key")` on an AWS node list → key read.
  rewritten = rewriteAliasedTagExpand(rewritten, transforms);
  rewritten = rewriteClassicTagExpandIdiom(rewritten, transforms);
  // Pass 2.73c: `parse toString(arraySort(tags)), "LD 'Key:'ALPHA:x …"` → key reads.
  rewritten = rewriteClassicTagParseIdiom(rewritten, transforms);

  // Pass 2.75: `tags` is a RECORD on the new side — string functions need toString().
  //
  // The classic entity's `tags` behaved like a string, so dashboards wrote
  // `matchesPhrase(tags, "*fap*")` directly. The Smartscape node still HAS a
  // `tags` column (verified: 2360/2360 ECS clusters and 36552 Lambdas carry it —
  // an earlier version of this pass wrongly assumed it was missing and blocked
  // 131 good queries). What changed is its TYPE: it is now a record, and passing
  // a record to a string matcher yields zero rows silently.
  //
  // Measured on AWS_ECS_CLUSTER with `*fap*`:
  //   classic `tags`              6 rows
  //   matchesPhrase(tags, …)      0 rows   <- record passed to a string matcher
  //   matchesPhrase(toString(tags), …)  12 rows   <- the fix
  // Condition is "the query reads Smartscape nodes", not "WE restructured the
  // fetch". Pass 0.8 emits `smartscapeNodes "AWS*"` for the metric-less
  // custom_device list idiom without setting didRewriteFetch, so its output kept
  // a bare `tags` and rendered empty — found on prod in ecsProcess and two
  // copies of it.
  if (fetchContext.didRewriteFetch || /\bsmartscapeNodes\b/.test(rewritten)) {
    const STRING_FNS = /\b(matchesPhrase|matchesValue|contains|startsWith|endsWith|lower|upper)\(\s*tags\s*(?=[,)])/g;
    if (STRING_FNS.test(rewritten)) {
      STRING_FNS.lastIndex = 0;
      rewritten = rewritten.replace(STRING_FNS, (_m, fn: string) => `${fn}(toString(tags)`);
      transforms.push({
        kind: 'entity-dim',
        before: 'tags',
        after: 'toString(tags)',
        detail: 'tags is a record on the new side; string functions need toString() or they match nothing',
      });
    }
  }

  // Pass 2.8: by-clause / non-carrier dim alignment.
  //
  // When a `dt.entity.X` dim gets swapped to `dt.smartscape.X` and used in a
  // `by:{...}` clause, that dim must actually be carried on the new metric
  // series — otherwise the grouping collapses to a single null-keyed row.
  // Most AWS Smartscape types (Lambda, EC2, RDS, etc.) ARE carriers per the
  // tenant probe (2026-05-12); ~14 are NOT (ECS, EFS, NAT Gateway, etc.).
  //
  // For each non-carrier dim used in a by-clause AFTER a metric was
  // rewritten, surface a warning telling the user what to substitute (the
  // CloudWatch dim implied by the metric's `.By.<Dim>` suffix, or `aws.arn`
  // as a universal fallback).
  if (transforms.some((t) => t.kind === 'metric-key')) {
    // Find every `dt.smartscape.<type>` reference inside a by-clause. Cheap
    // proxy: scan for `by:` followed by a `dt.smartscape.X` token.
    const BY_DIM_RE = /\bby\s*:\s*\{[^}]*?\bdt\.smartscape\.([a-z0-9_]+)/g;
    BY_DIM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    const seen = new Set<string>();
    while ((m = BY_DIM_RE.exec(rewritten)) !== null) {
      const dimSlug = m[1]!;
      const nodeType = dimSlug.toUpperCase();
      if (seen.has(nodeType)) continue;
      seen.add(nodeType);
      // Only warn for types we KNOW are not carriers. Unknown types stay
      // silent (a noisy "we don't know" warning has no actionable signal).
      if (isMetricCarrier(nodeType)) continue;
      if (!isKnownNonCarrier(nodeType)) continue;

      // Best-effort: find a CloudWatch dim from a nearby `.By.<Dim>` segment.
      const byDimMatch = /\bcloud\.aws\.[a-z0-9_]+\.[A-Za-z0-9]+\.By\.([A-Za-z0-9.]+)/.exec(
        rewritten
      );
      const suggestion = byDimMatch
        ? `by:{ ${byDimMatch[1]!.split('.').join(', ')} }`
        : 'by:{ aws.arn }';

      warnings.push({
        // Not blocking: the DQL runs and the metric data flows — only the
        // grouping degrades (collapses to one null bucket). The fix is a
        // mechanical by-clause dim swap, so this is a verify-me caveat, not a
        // "can't convert". (Most former non-carriers now carry their dim — see
        // metric-dim-carriers.ts re-probe — so this fires rarely.)
        kind: 'dim-not-carried',
        text:
          `by:{ dt.smartscape.${dimSlug} } — the ${nodeType} Smartscape dim isn't carried on ` +
          `the new metric series, so this grouping collapses all rows to a single null-keyed ` +
          `bucket. Substitute: ${suggestion} (derived from the metric's CloudWatch dim suffix), ` +
          `or use 'by:{ aws.arn }' as a universal fallback.`,
        reference: SKILL_REFS.typeMappings,
        match: `dt.smartscape.${dimSlug}`,
      });
    }
  }

  // Pass 2.9: an entity column filled with classic id literals → dropped.
  rewritten = dropClassicIdEntityColumns(rewritten, transforms);

  // Pass 3: detect constructs we don't auto-rewrite — flag them.
  const flagPatterns: Array<{
    re: RegExp;
    kind: Warning['kind'];
    text: string;
    reference?: string;
  }> = [
    {
      re: CLASSIC_ENTITY_SELECTOR_PATTERN,
      kind: 'classic-entity-selector',
      text:
        'classicEntitySelector(...) needs manual migration: resolve each predicate, run fieldsSnapshot, ' +
        'then choose Check 1 (direct dim filter), Check 2 (getNodeField), or Check 3 (smartscapeNodes subquery).',
      reference: SKILL_REFS.massData,
    },
    {
      re: ENTITY_ID_LITERAL_PATTERN,
      kind: 'classic-id-literal',
      text:
        'Hardcoded classic entity ID found. Classic IDs do not carry over to Smartscape — wrap with toSmartscapeId() or look up the matching Smartscape ID.',
      reference: SKILL_REFS.dqlFunctions,
    },
  ];

  // A classicEntitySelector we DELIBERATELY left classic because its subject is
  // a non-AWS entity is out of scope, not a blocker — Pass 1.5 already recorded
  // a non-blocking `non-aws-entity` note for it. Flagging it here too would mark
  // an AWS dashboard blocked for a tile the AWS migration never owned.
  const outOfScopeSelector = (text: string, idx: number): boolean => {
    const before = text.slice(Math.max(0, idx - 120), idx);
    const m = new RegExp('\\bin\\(\\s*`?dt\\.entity\\.([\\w:]+)`?\\s*,\\s*$').exec(before);
    return !!m && entityScope(m[1]!) !== 'aws';
  };

  for (const fp of flagPatterns) {
    fp.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = fp.re.exec(rewritten)) !== null) {
      if (fp.kind === 'classic-entity-selector' && outOfScopeSelector(rewritten, m.index)) continue;
      warnings.push({ kind: fp.kind, text: fp.text, reference: fp.reference, match: m[0] });
    }
  }

  // Late cleanup: cast smartscape ID dims used in `in(...)` filters to string,
  // name any bare getNodeName/getNodeField fieldsAdd operand (a classic bare
  // dim-field ref that auto-named its column), then drop duplicate columns/dims a
  // collapse may have produced in a fields/by:{} clause.
  rewritten = dropCustomDeviceGroup(rewritten, transforms);
  rewritten = renameNodeFieldArgs(rewritten, transforms);
  rewritten = useEnrichedTagDims(rewritten, index, transforms, warnings);
  warnObjectOnlyAttributes(rewritten, warnings);
  rewritten = pruneByDimsNotOnKey(rewritten, transforms, warnings);
  warnDeadMetricVariant(rewritten, index, warnings);
  rewritten = rewriteSmartscapeIdFilter(rewritten, transforms);
  rewritten = nameBareEntityOperands(rewritten, transforms);
  // After naming: a load balancer name compared with its classic `app/<name>/<id>`
  // form is read from the ARN (a bare operand must already carry its column name).
  rewritten = rewriteClassicElbName(rewritten, original, transforms);
  rewritten = dedupeFieldsClauses(rewritten, transforms);
  rewritten = dedupeByClauses(rewritten, transforms);
  rewritten = nullSafeNegatedTagMatches(rewritten, original, transforms);

  return { original, rewritten, transforms, warnings };
}

// ─── Late: a negated tag-record match stays true for an untagged resource ────
//
// Classic tags are an array, so `NOT matchesValue(tags, "[AWS]K:v")` is TRUE for a
// resource without K. The record read `tags[K]` is null there, the predicate is
// null, NOT null is null, and `filter` drops the resource. `filterOut` and `if()`
// treat null like false, so only an explicit NOT changes the result. Measured on
// sfz80352 2026-12-01 with `data record(…)`: `filter NOT matchesValue(t[K], "cuw")`
// dropped the record without K; `NOT coalesce(…, false)` kept it. Found in the
// dql alerts tests notebook and the Aurora replica-lag alert. Only predicates this
// translation produced are wrapped: one the query already had is left as written.
const NEGATED_TAG_READ = /(?:\btags|getNodeField\([^()]*"tags:aws"\)|`tags:aws`)\[[^\]]+\]|`aws\.tags\.[^`]+`|\baws\.tags\.[\w-]+/;
function nullSafeNegatedTagMatches(input: string, original: string, transforms: Transform[]): string {
  const wrap = (neg: string, gap: string, expr: string): string => {
    transforms.push({
      kind: 'entity-dim',
      before: `${neg}${gap}${expr}`,
      after: `${neg}${gap}coalesce(${expr}, false)`,
      detail: 'negated tag match → null-safe: classic kept resources without the tag, a record read is null for them',
    });
    return `${neg}${gap}coalesce(${expr}, false)`;
  };
  let out = '';
  let last = 0;
  const call = /\b(NOT|not)(\s+)(?:matchesValue|matchesPhrase|contains|startsWith|endsWith|in)\(/g;
  for (let m = call.exec(input); m; m = call.exec(input)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let quote: string | null = null;
    let close = -1;
    for (let i = open; i < input.length; i++) {
      const ch = input[i]!;
      if (quote) { if (ch === quote && input[i - 1] !== '\\') quote = null; continue; }
      if (ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) { close = i; break; }
    }
    if (close < 0) continue;
    const expr = input.slice(m.index + m[1]!.length + m[2]!.length, close + 1);
    const firstArg = splitTopLevel(input.slice(open + 1, close))[0] ?? '';
    if (!NEGATED_TAG_READ.test(firstArg) || original.includes(expr)) continue;
    out += input.slice(last, m.index) + wrap(m[1]!, m[2]!, expr);
    last = close + 1;
    call.lastIndex = close + 1;
  }
  out += input.slice(last);
  // `NOT tags[K] == "v"` — the classic `NOT in(tags, "[AWS]K:v")` after the key compare.
  const tagRead = NEGATED_TAG_READ.source;
  return out.replace(new RegExp(`\\b(NOT|not)(\\s+)((?:${tagRead})\\s*==\\s*(?:"[^"]*"|\\$\\w+))`, 'g'), (full, neg: string, gap: string, expr: string) =>
    original.includes(expr) ? full : wrap(neg, gap, expr)
  );
}

// ─── Pass 2.9: entity column filled with classic ids → dropped ───────────────
//
// Alerts owners wrote on the new metrics (5 on nic55601: BTN log delivery and
// valkey, EAI DocDB) attach events by assigning classic ids to the entity column:
//
//   | fieldsAdd dt.entity.custom_device = if(LogGroupName == "/ecs/…-qa-taskDef",
//       "CUSTOM_DEVICE-126D88C790455D17", else: "CUSTOM_DEVICE-B446D1E887C3A57D")
//
// Classic ids name nothing on the new side, so after the dim swap the column
// holds ids no Smartscape node has. The series' own dt.smartscape_source.id is
// the entity, which the alert binding adds; the reviewer of BTN Log delivery
// (alert batch-11) deleted the line. Dropped only when every value the
// expression can take is a classic id literal and nothing later reads the column.
function dropClassicIdEntityColumns(input: string, transforms: Transform[]): string {
  const mask = codeMask(input);
  let out = input;
  for (const m of [...input.matchAll(/\|\s*fieldsAdd\s+(dt\.smartscape\.[a-z0-9_]+)\s*=\s*/g)].reverse()) {
    if (!mask[m.index!]) continue;
    const rhsStart = m.index! + m[0].length;
    let depth = 0;
    let end = rhsStart;
    for (; end < input.length; end++) {
      if (!mask[end]) continue;
      const ch = input[end]!;
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (depth === 0 && (ch === '|' || ch === ',')) break;
    }
    if (input[end] === ',') continue; // several assignments in one fieldsAdd: leave it
    if (!onlyClassicIds(input.slice(rhsStart, end).trim())) continue;
    const dim = m[1]!;
    const later = input.slice(end);
    const laterMask = mask.slice(end);
    const read = [...later.matchAll(new RegExp(`(?<![\\w.])${escapeRegExp(dim)}(?![\\w.])`, 'g'))].some((r) => laterMask[r.index!]);
    if (read) continue;
    let from = m.index!;
    while (from > 0 && /\s/.test(input[from - 1]!)) from--;
    const cut = input.slice(from, end).replace(/\s+$/, '');
    out = out.slice(0, from) + out.slice(from + cut.length);
    transforms.push({
      kind: 'entity-dim',
      before: cut.trim(),
      after: '',
      detail: `${dim} filled with classic entity ids dropped: classic ids name nothing on the new side; the series' own dt.smartscape_source.id is the entity`,
    });
  }
  return out;
}

/** True when every value `expr` can take is a classic id literal: `"CUSTOM_DEVICE-…"` or an if()/else chain of them. */
function onlyClassicIds(expr: string): boolean {
  const e = expr.trim();
  if (/^"[A-Z][A-Z0-9_]*-[0-9A-F]{16}"$/.test(e)) return true;
  const head = /^if\s*\(/.exec(e);
  if (!head) return false;
  const mask = codeMask(e);
  const args: string[] = [];
  let depth = 0;
  let from = head[0].length;
  let i = from;
  for (; i < e.length; i++) {
    if (!mask[i]) continue;
    const ch = e[i]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && ch === ',') {
      args.push(e.slice(from, i));
      from = i + 1;
    }
  }
  if (i !== e.length - 1) return false; // the if() must be the whole expression
  args.push(e.slice(from, i));
  if (args.length < 2 || args.length > 3) return false;
  const values = [args[1]!, ...(args[2] ? [args[2].replace(/^\s*else\s*:/, '')] : [])];
  return values.every(onlyClassicIds);
}

/**
 * Find each `in(<dim>, classicEntitySelector("..."))` and replace with the
 * translated filter clause. Handles both `dt.entity.<type>` and the
 * already-rewritten `dt.smartscape.<type>` forms.
 *
 * Implemented by manual paren-balancing rather than pure regex, because the
 * selector string can contain nested parens and quoted commas.
 */
function rewriteClassicSelectorIns(
  input: string,
  transforms: Transform[],
  warnings: Warning[],
  mzTags?: MzTagIndex
): string {
  // custom_device isn't in the entity-type table (it's "not planned"), but the
  // query's metric service disambiguates it to a real node type — the same
  // bridge Pass 1.55 uses for `by:{}`/`fetch`. Resolve it up front so the
  // dominant anomaly-detector shape
  // `in(dt.entity.custom_device, classicEntitySelector("type(custom_device),tag(...)"))`
  // translates instead of bailing on the unmapped custom_device dim.
  const cdService = serviceFromClassicKeyInQuery(input);
  const cdNodeType = cdService ? nodeTypeForMetricService(cdService) : undefined;
  const customDeviceDim = cdNodeType ? smartscapeDimForNodeType(cdNodeType) : undefined;

  // Find all `in(` openings followed by a classic/smartscape dim ref, then
  // walk the parens to find the matching close.
  const result: string[] = [];
  let i = 0;
  while (i < input.length) {
    const remaining = input.slice(i);
    const m = /^in\(\s*(`?dt\.(?:entity|smartscape)\.[\w:]+`?)\s*,\s*classicEntitySelector\(\s*"((?:\\.|[^"\\])*)"\s*\)\s*\)/.exec(remaining);
    if (!m) {
      result.push(input[i]!);
      i++;
      continue;
    }
    const fullMatch = m[0];
    const dimRef = m[1]!;
    const selectorStr = m[2]!;

    // Determine the smartscape dim to use. If user wrote dt.entity.X, look
    // up the mapping; if they already wrote dt.smartscape.X, use as-is.
    const cleanDim = dimRef.replace(/^`|`$/g, '');
    let smartscapeDim = cleanDim;

    // DIM-INDEPENDENT SHORT-CIRCUIT. Some predicates translate to filters on the
    // METRIC's own dimensions rather than on the entity — notably `mzName(...)`,
    // which becomes an enriched-tag filter (`aws.tags.<key>`). When a selector
    // reduces ENTIRELY to those, the outer `in(<dim>, …)` wrapper is irrelevant:
    // the filter selects the right series no matter which entity dim it was
    // hung off. That matters because the grouping dims these selectors use
    // (`custom_device_group`) have no Smartscape node at all, so the dim-based
    // path below would bail and block an otherwise perfectly convertible query.
    const dimFreeAst = safeParseSelector(selectorStr);
    if (dimFreeAst) {
      const t = translateSelector(dimFreeAst, cleanDim, { defaultTagContext: 'aws', mzTags });
      if (t.filter && t.complete && !t.filter.includes('getNodeField(')) {
        transforms.push({
          kind: 'classic-selector',
          before: fullMatch,
          after: t.filter,
          detail: 'selector reduced to native metric-dimension filters — outer entity dim not needed',
        });
        for (const note of t.notes) {
          warnings.push({ kind: 'classic-selector-note', text: note, reference: SKILL_REFS.massData });
        }
        result.push(t.filter);
        i += fullMatch.length;
        continue;
      }
    }

    if (cleanDim.startsWith('dt.entity.')) {
      const entityType = cleanDim.slice('dt.entity.'.length);
      // AWS-only scope. `dt.entity.service` / `host` / k8s / Azure are APM or
      // general-migration entities: converting their classicEntitySelector
      // filter produces a Smartscape query the tile never asked for and breaks
      // it. Reviewers repeatedly reverted these ("many non-AWS tiles converted
      // that needed to be reverted" — CUX Metrics, EA EKS, EDJ-Partner
      // Management). Leave them classic with a non-blocking note, exactly as
      // Pass 2's dim sweep already does.
      // Non-AWS entity (APM service, host, …). We still remove the
      // classicEntitySelector — nothing should depend on the classic selector
      // engine — but we translate against the CLASSIC dimension rather than a
      // Smartscape one. The SERVICE node carries no tags at all, so the
      // Smartscape route that works for AWS silently matches nothing here.
      // See translateSelectorClassic for the tenant-verified equivalences.
      if (entityScope(entityType) === 'non-aws') {
        const ast = safeParseSelector(selectorStr);
        const t = ast ? translateSelectorClassic(ast, cleanDim) : null;
        if (t && t.filter && t.complete) {
          transforms.push({
            kind: 'classic-selector',
            before: fullMatch,
            after: t.filter,
            detail: `non-AWS entity — translated against the classic dimension (${cleanDim}), no classicEntitySelector`,
          });
          for (const note of t.notes) {
            warnings.push({ kind: 'classic-selector-note', text: note, reference: SKILL_REFS.massData });
          }
          result.push(t.filter);
          i += fullMatch.length;
          continue;
        }
        // Couldn't translate every predicate — leaving a HALF-converted filter
        // would change what the tile matches, so keep it intact and say why.
        noteNonAwsEntity(warnings, entityType);
        for (const note of t?.notes ?? []) {
          warnings.push({ kind: 'classic-entity-selector', text: note, reference: SKILL_REFS.massData });
        }
        result.push(fullMatch);
        i += fullMatch.length;
        continue;
      }
      const mapping = classicEntityToSmartscape(entityType);
      let resolvedDim = mapping?.smartscapeDimension;
      // custom_device has no entity-table mapping; fall back to the metric-
      // service disambiguation resolved above.
      if (!resolvedDim && entityType === 'custom_device' && customDeviceDim) {
        resolvedDim = customDeviceDim;
        if (cdService && isMultiNodeService(cdService)) {
          warnings.push({
            kind: 'custom-device-disambiguated',
            text:
              `classicEntitySelector on custom_device resolved to ${cdNodeType} via service "${cdService}", ` +
              `but that service emits metrics under >1 node type (${MULTI_NODE_SERVICES[cdService]!.join(', ')}). ` +
              `Verify the filter targets the intended grain.`,
          });
        }
      }
      if (!resolvedDim) {
        warnings.push({
          kind: 'unmapped-entity-type',
          text: `classicEntitySelector wraps an unmapped entity type ${cleanDim}; left unchanged.`,
          match: fullMatch,
        });
        result.push(fullMatch);
        i += fullMatch.length;
        continue;
      }
      smartscapeDim = resolvedDim;
    }

    // Parse + translate.
    const ast = parseSelector(unescapeDqlString(selectorStr));
    const translation = translateSelector(ast, smartscapeDim, { defaultTagContext: 'aws', mzTags });

    if (!translation.filter) {
      warnings.push({
        kind: 'classic-entity-selector',
        text:
          `classicEntitySelector("${selectorStr}") produced no auto-translatable predicates.\n` +
          translation.notes.map((n) => `  - ${n}`).join('\n'),
        reference: 'dt-migration/references/mass-data-filtering-strategy.md',
        match: fullMatch,
      });
      result.push(fullMatch);
      i += fullMatch.length;
      continue;
    }

    transforms.push({
      kind: 'classic-selector',
      before: fullMatch,
      after: translation.filter,
      detail: `predicates=${ast.length}; defaulted to Check 2 (getNodeField) — verify with fieldsSnapshot.`,
    });
    // A COMPLETE translation (every predicate produced a clause) means the
    // filter is correct and its notes are advisory (e.g. assumed tag context) —
    // emit them non-blocking. An INCOMPLETE one dropped a predicate, so the
    // filter is wrong; keep those notes blocking so the asset is flagged.
    const noteKind: Warning['kind'] = translation.complete ? 'classic-selector-note' : 'classic-entity-selector';
    for (const note of translation.notes) {
      warnings.push({
        kind: noteKind,
        text: note,
        reference: 'dt-migration/references/mass-data-filtering-strategy.md',
      });
    }
    result.push(translation.filter);
    i += fullMatch.length;
  }
  return result.join('');
}

function unescapeDqlString(s: string): string {
  return s.replace(/\\(.)/g, '$1');
}

// ─── Pass 1.6: fetch dt.entity.X → smartscapeNodes <TYPE> ─────────────────

interface FetchContext {
  sourceSmartscapeType: string | null;
  didRewriteFetch: boolean;
}

const FETCH_ENTITY_PATTERN = /\bfetch\s+`?dt\.entity\.([\w:]+)`?/g;

// The classic custom_device entity.type → Smartscape node-type map now lives in
// `aws-service-node-types.ts` (SERVICE_NODE_TYPE_MAP + CUSTOM_DEVICE_TYPE_ALIASES),
// derived empirically by `discover-entity-types`. Resolve via
// nodeTypeForMetricService / nodeTypeForCustomDeviceType.

// ─── Pass 0.5: credential-lookup-chain → smartscapeNodes ──────────────────
//
// The dominant Pass-0 bailout idiom (97 of 106 DynamoDB bailouts, plus
// Lambda/etc.) is a custom_device metric joined through the classic
// "connection" relationship to recover the account name:
//
//   timeseries <agg>(cloud.aws.<svc>.<metric>), by:{dt.entity.custom_device}
//   | lookup [fetch dt.entity.custom_device
//       | fieldsAdd dt.entity.aws_credentials = accessible_by[dt.entity.aws_credentials][0]],
//       sourceField:dt.entity.custom_device, lookupField:id, prefix:"device."
//   | fieldsAdd dt.entity.aws_credentials = device.accessible_by[dt.entity.aws_credentials][0]
//   | lookup [fetch dt.entity.aws_credentials | fields name = entity.name, id],
//       sourceField:dt.entity.aws_credentials, lookupField:id, prefix:"account."
//   | filter account.name == "<conn>"  | filter like(device.entity.name, "…")  | summarize …
//
// custom_device alone is "not-planned" (hence the bailout), but the metric
// key's service segment disambiguates it to a concrete Smartscape node
// (`cloud.aws.dynamodb.*` → AWS_DYNAMODB_TABLE). With the node type known,
// the two lookups collapse to the readable Smartscape form the user
// hand-verified (keep the lookups, no static account-id map):
//
//   | lookup [smartscapeNodes <TYPE> | fields name, id, aws.account.id],
//       sourceField:dt.smartscape.<type>, lookupField:id, prefix:"device."
//   | lookup [smartscapeNodes AWS_ACCOUNT | fields name, aws.account.id],
//       sourceField:device.aws.account.id, lookupField:aws.account.id, prefix:"account."
//
// CAVEAT (warned): the classic `account.name` filter targets a single
// *credential* (connection); the Smartscape AWS_ACCOUNT node is one-per-
// account. When an account has >1 classic credential, the rewritten filter
// is broader. Verified on tenant nic55601 (account 560380317052 has two
// credentials, DEV-CustomerTechnology + …-EGY).
const CREDENTIAL_LOOKUP_CHAIN_RE = new RegExp(
  '\\|\\s*lookup\\s*\\[\\s*fetch\\s+`?dt\\.entity\\.custom_device`?\\s*' +
    '\\|\\s*fieldsAdd\\s+`?dt\\.entity\\.aws_credentials`?\\s*=\\s*accessible_by\\[`?dt\\.entity\\.aws_credentials`?\\]\\[0\\]\\s*\\]\\s*,\\s*' +
    'sourceField\\s*:\\s*`?dt\\.entity\\.custom_device`?\\s*,\\s*lookupField\\s*:\\s*id\\s*,\\s*prefix\\s*:\\s*"device\\."\\s*' +
    '\\|\\s*fieldsAdd\\s+`?dt\\.entity\\.aws_credentials`?\\s*=\\s*device\\.accessible_by\\[`?dt\\.entity\\.aws_credentials`?\\]\\[0\\]\\s*' +
    '\\|\\s*lookup\\s*\\[\\s*fetch\\s+`?dt\\.entity\\.aws_credentials`?\\s*' +
    '\\|\\s*fields\\s+name\\s*=\\s*entity\\.name\\s*,\\s*id\\s*\\]\\s*,\\s*' +
    'sourceField\\s*:\\s*`?dt\\.entity\\.aws_credentials`?\\s*,\\s*lookupField\\s*:\\s*id\\s*,\\s*prefix\\s*:\\s*"account\\."',
  'g'
);

/** Derive the AWS service segment from the first classic metric key in the query. */
function serviceFromClassicKeyInQuery(input: string): string | null {
  const m = /(?:dt\.)?cloud\.aws\.([a-z0-9_]+)\./.exec(input);
  return m ? m[1]! : null;
}

function rewriteCredentialLookupChain(
  input: string,
  transforms: Transform[],
  warnings: Warning[]
): string {
  CREDENTIAL_LOOKUP_CHAIN_RE.lastIndex = 0;
  if (!CREDENTIAL_LOOKUP_CHAIN_RE.test(input)) return input;

  // Disambiguate custom_device via the metric's service segment.
  const service = serviceFromClassicKeyInQuery(input);
  if (!service) return input;
  const nodeType = nodeTypeForMetricService(service);
  if (!nodeType) {
    // Recognized the idiom but can't resolve the service to a node type —
    // leave it for the bailout, but leave a breadcrumb for table expansion.
    warnings.push({
      kind: 'entity-relationship-traversal',
      text:
        `Recognized a custom_device credential-lookup chain for service "${service}", but no ` +
        `Smartscape node type is mapped for it in SERVICE_NODE_TYPE_MAP (aws-service-node-types.ts). ` +
        `Run \`cct discover-entity-types\` and add it to auto-convert this shape.`,
      reference: SKILL_REFS.specialCases,
    });
    return input;
  }
  const dim = smartscapeDimForNodeType(nodeType);

  // 1. Replace the two-lookup credential block with the Smartscape form.
  CREDENTIAL_LOOKUP_CHAIN_RE.lastIndex = 0;
  let out = input.replace(
    CREDENTIAL_LOOKUP_CHAIN_RE,
    () =>
      `| lookup [smartscapeNodes ${nodeType} | fields name, id, aws.account.id], ` +
      `sourceField:${dim}, lookupField:id, prefix:"device."\n` +
      `| lookup [smartscapeNodes AWS_ACCOUNT | fields name, aws.account.id], ` +
      `sourceField:device.aws.account.id, lookupField:aws.account.id, prefix:"account."`
  );

  // 2. Any remaining `dt.entity.custom_device` references in this query are
  //    this service's table/resource — rewrite them to the resolved dim so
  //    the by-clause, entityName(...), etc. all align. (The block above no
  //    longer contains custom_device, so this only touches head/tail refs.)
  out = out.replace(/`?dt\.entity\.custom_device`?/g, dim);

  // 3. device.entity.name → device.name (the lookup now selects bare `name`).
  out = out.replace(/\bdevice\.entity\.name\b/g, 'device.name');

  transforms.push({
    kind: 'entity-dim',
    before: 'lookup [fetch dt.entity.custom_device … accessible_by[aws_credentials]] → lookup [fetch dt.entity.aws_credentials …]',
    after: `lookup [smartscapeNodes ${nodeType} … aws.account.id] → lookup [smartscapeNodes AWS_ACCOUNT …]`,
    detail: `credential-lookup chain collapsed; custom_device disambiguated to ${nodeType} via metric service "${service}"`,
  });
  warnings.push({
    kind: 'credential-collapsed',
    text:
      `Collapsed a classic credential (connection) lookup to an AWS_ACCOUNT join. A single AWS ` +
      `account can have multiple classic credentials, but Smartscape has one AWS_ACCOUNT node per ` +
      `account — so the rewritten \`account.name == "…"\` filter is BROADER than the classic ` +
      `single-credential filter. Verify intent for multi-credential accounts.`,
    reference: SKILL_REFS.specialCases,
  });
  return out;
}

// Pass 0.6 — the fieldsAdd-form of the same credential→account resolution. The
// canonical 2-line idiom (2,587 panels) reads the account name by traversing
// the classic `accessible_by` relationship to the credential entity:
//   | fieldsAdd dt.entity.aws_credentials = entityAttr(dt.entity.custom_device, "accessible_by")[dt.entity.aws_credentials][0]
//   | fieldsAdd <acct> = lower(entityName(dt.entity.aws_credentials))
// There is NO resource→AWS_ACCOUNT edge in Smartscape (a `getNodeField(x,
// "accessible_by")[…]` traversal silently returns empty). The account is a
// denormalized field — so resolve it the same way Pass 0.5 does: join the
// resource node for its `aws.account.id`, then join AWS_ACCOUNT for the name.
const CREDENTIAL_FIELDSADD_RE =
  /\|\s*fieldsAdd\s+dt\.entity\.aws_credentials\s*=\s*entityAttr\(\s*dt\.entity\.custom_device\s*,\s*"accessible_by"\)\s*\[\s*dt\.entity\.aws_credentials\s*\]\s*\[\s*0\s*\]\s*\r?\n\s*\|\s*fieldsAdd\s+(\w+)\s*=\s*(lower\(\s*)?entityName\(\s*dt\.entity\.aws_credentials\s*\)\s*(\))?/g;

/**
 * Add `aws.account.name` to each resource by-clause (one grouping custom_device),
 * so the native account-name dimension is available without a lookup. Returns
 * ok=false when there's no such by-clause to inject into (caller falls back).
 * The native dim equals the AWS_ACCOUNT node name (tenant-verified on nic55601).
 */
function injectAccountNameDim(input: string): { text: string; ok: boolean } {
  let ok = false;
  const text = input.replace(/\bby\s*:\s*\{([^}]*)\}/g, (full, body: string) => {
    if (!/custom_device/.test(body)) return full; // only the resource's grouping
    ok = true;
    if (/\baws\.account\.name\b/.test(body)) return full; // already present
    return `by:{${body.trim()}, aws.account.name}`;
  });
  return { text, ok };
}

function rewriteCredentialFieldsAdd(
  input: string,
  transforms: Transform[],
  warnings: Warning[]
): string {
  CREDENTIAL_FIELDSADD_RE.lastIndex = 0;
  if (!CREDENTIAL_FIELDSADD_RE.test(input)) return input;
  const service = serviceFromClassicKeyInQuery(input);
  const nodeType = service ? nodeTypeForMetricService(service) : undefined;
  if (!service || !nodeType) return input; // unresolved → leave for generic passes
  const dim = smartscapeDimForNodeType(nodeType);

  // Preferred: the native `aws.account.name` dimension (== AWS_ACCOUNT node name,
  // tenant-verified) — split the resource's by-clause on it, no lookups. Falls
  // back to the AWS_ACCOUNT join if the by-clause can't take the dim.
  const inj = injectAccountNameDim(input);
  CREDENTIAL_FIELDSADD_RE.lastIndex = 0;
  let out: string;
  if (inj.ok) {
    out = inj.text.replace(
      CREDENTIAL_FIELDSADD_RE,
      (_full, acctVar: string, lowerOpen: string | undefined, lowerClose: string | undefined) =>
        `| fieldsAdd ${acctVar} = ${lowerOpen ?? ''}aws.account.name${lowerClose ?? ''}`
    );
    transforms.push({
      kind: 'entity-dim',
      before: 'fieldsAdd dt.entity.aws_credentials = entityAttr(custom_device,"accessible_by")[…] → entityName(…)',
      after: `by:{…, aws.account.name} → ${'lower(aws.account.name)'} (native account dimension, no lookups)`,
      detail: `credential field-read collapsed to the native aws.account.name dim; custom_device → ${nodeType} via service "${service}"`,
    });
  } else {
    out = input.replace(
      CREDENTIAL_FIELDSADD_RE,
      (_full, acctVar: string, lowerOpen: string | undefined, lowerClose: string | undefined) =>
        `| lookup [smartscapeNodes ${nodeType} | fields name, id, aws.account.id], ` +
        `sourceField:${dim}, lookupField:id, prefix:"device."\n` +
        `| lookup [smartscapeNodes AWS_ACCOUNT | fields name, aws.account.id], ` +
        `sourceField:device.aws.account.id, lookupField:aws.account.id, prefix:"account."\n` +
        `| fieldsAdd ${acctVar} = ${lowerOpen ?? ''}account.name${lowerClose ?? ''}`
    );
    transforms.push({
      kind: 'entity-dim',
      before: 'fieldsAdd dt.entity.aws_credentials = entityAttr(custom_device,"accessible_by")[…] → entityName(…)',
      after: `lookup [smartscapeNodes ${nodeType} … aws.account.id] → lookup [smartscapeNodes AWS_ACCOUNT …] → account.name`,
      detail: `credential field-read collapsed; custom_device disambiguated to ${nodeType} via metric service "${service}"`,
    });
  }
  // Align remaining custom_device refs (by-clause, entityAttr(…,"arn"), etc.).
  out = out.replace(/`?dt\.entity\.custom_device`?/g, dim);
  warnings.push({
    kind: 'credential-collapsed',
    text:
      `Collapsed a classic credential (connection) field-read to an AWS_ACCOUNT join. A single AWS ` +
      `account can have multiple classic credentials, but Smartscape has one AWS_ACCOUNT node per ` +
      `account — so any \`account.name\`-based filter is BROADER than the classic single-credential ` +
      `one. Verify intent for multi-credential accounts.`,
    reference: SKILL_REFS.specialCases,
  });
  return out;
}

// Pass 0.7 — the credential→account-id LOOKUP-JOIN idiom (distinct from Pass
// 0.5's nested-lookup chain and 0.6's entityName field-read). The dominant
// blocked shape on the corpus: the resource is on the main stream and a single
// lookup into dt.entity.aws_credentials pulls `awsAccountId` per row:
//   | fieldsAdd <cred>=accessible_by[dt.entity.aws_credentials][0], …
//   | lookup [fetch dt.entity.aws_credentials | fieldsadd …, awsAccountId],
//       sourceField:<cred>, lookupField:id, prefix:"P."
//   | fieldsRename <x> = P.awsAccountId
// In Smartscape the account is a denormalized `aws.account.id` field on the
// resource node, so the whole extract+lookup scaffold collapses to that field.
// Conservative by construction: applies the removal, then REVERTS unless the
// result is a clean full collapse (no credential remnant, no dangling prefixed
// field) — so variant shapes fall through to the generic warning rather than
// emit a half-rewritten (broken) query.
const CRED_ACCOUNT_LOOKUP_RE =
  /\|\s*lookup\s*\[\s*fetch\s+`?dt\.entity\.aws_credentials`?\b[^\]]*\]\s*,\s*sourceField\s*:\s*`?(\w+)`?\s*,\s*lookupField\s*:\s*id\b\s*(?:,\s*prefix\s*:\s*"([^"]*)")?/;
const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `<cred> = (arrayFirst()? accessible_by[dt.entity.aws_credentials][0])`
const CRED_VAL =
  '(?:arrayFirst\\(\\s*)?accessible_by\\[\\s*`?dt\\.entity\\.aws_credentials`?\\s*\\](?:\\s*\\[\\s*0\\s*\\])?\\s*\\)?';

function dropCredAssignment(s: string, credField: string): string {
  const f = reEsc(credField);
  const variants = [
    new RegExp(`\\s*,\\s*${f}\\s*=\\s*${CRED_VAL}`), // ", cred = …"
    new RegExp(`${f}\\s*=\\s*${CRED_VAL}\\s*,\\s*`), // "cred = …, "
    new RegExp(`\\|\\s*fieldsAdd\\s+${f}\\s*=\\s*${CRED_VAL}\\s*(?=\\||$)`), // sole fieldsAdd
  ];
  for (const r of variants) if (r.test(s)) return s.replace(r, '');
  return s;
}

function rewriteCredentialAccountLookup(
  input: string,
  transforms: Transform[],
  warnings: Warning[]
): string {
  const m = CRED_ACCOUNT_LOOKUP_RE.exec(input);
  if (!m) return input;
  const credField = m[1]!;
  const prefix = m[2] ?? '';
  const lookupBlock = m[0];

  // Must be the accessible_by-sourced credential id we understand.
  if (!new RegExp(`\\b${reEsc(credField)}\\s*=\\s*${CRED_VAL}`).test(input)) return input;

  let out = input.replace(lookupBlock, '');
  out = dropCredAssignment(out, credField);
  if (prefix) out = out.split(`${prefix}awsAccountId`).join('aws.account.id');

  // Commit only on a clean, complete collapse — otherwise no-op (a variant we
  // didn't fully handle stays for the generic warning, never half-rewritten).
  const remnant =
    /accessible_by\[\s*`?dt\.entity\.aws_credentials/.test(out) ||
    /\bdt\.entity\.aws_credentials\b/.test(out) ||
    (prefix !== '' && new RegExp(`${reEsc(prefix)}\\w`).test(out)) ||
    new RegExp(`(?<![.\\w])${reEsc(credField)}\\b`).test(out);
  if (remnant) return input;

  transforms.push({
    kind: 'entity-dim',
    before: 'fieldsAdd <cred>=accessible_by[aws_credentials][0] | lookup [fetch dt.entity.aws_credentials … awsAccountId]',
    after: 'aws.account.id (denormalized on the resource node)',
    detail: 'credential→account-id lookup collapsed; Smartscape carries aws.account.id directly on the resource',
  });
  warnings.push({
    kind: 'credential-collapsed',
    text:
      `Collapsed a classic credential→account-id lookup (\`lookup [fetch dt.entity.aws_credentials … ` +
      `awsAccountId]\`) to the resource node's denormalized \`aws.account.id\`. A single AWS account can ` +
      `have multiple classic credentials but one Smartscape AWS_ACCOUNT — verify intent for ` +
      `multi-credential accounts, and that the account id still lands on the grouped/renamed column.`,
    reference: SKILL_REFS.specialCases,
  });
  return out;
}

// `fetch dt.entity.custom_device | filter entity.type == "cloud:aws:X"` — the
// adjacent fetch+filter pair. Collapsed to `smartscapeNodes <TYPE>` (the filter
// is redundant once the node type is fixed).
const CUSTOM_DEVICE_FETCH_FILTER_RE =
  /\bfetch\s+`?dt\.entity\.custom_device`?\s*(?:\r?\n)?\s*\|\s*filter\s+`?entity\.type`?\s*==\s*"([^"]+)"/g;
const BARE_FETCH_CUSTOM_DEVICE_RE = /\bfetch\s+`?dt\.entity\.custom_device`?/g;
const CUSTOM_DEVICE_REF_RE = /`?dt\.entity\.custom_device`?/g;
const CUSTOM_DEVICE_ENTITY_TYPE_RE = /\bentity\.type\b\s*==\s*"(cloud:aws:[a-z0-9_:]+)"/;

/**
 * Pass 1.55 — disambiguate `dt.entity.custom_device` to a real Smartscape node
 * type. Custom_device is "not planned" in Smartscape and would otherwise bail,
 * but classic AWS dashboards use it as a generic wrapper around services that
 * DO have node types. The service is named by the query's metric key
 * (`cloud.aws.<service>.…`) or an explicit `entity.type == "cloud:aws:X"`
 * filter; the empirical bridge (aws-service-node-types.ts) maps it to the node
 * type. `fetch` → `smartscapeNodes <TYPE>`; bare references → `dt.smartscape.<type>`.
 *
 * Leaves the query untouched when the service can't be resolved (so the
 * downstream not-planned warning still fires). Warns ONLY when the result needs
 * human review — a multi-node grain default (rds/docdb/neptune) or a remaining
 * classic credential/account traversal — so high-confidence conversions (e.g. a
 * Lambda `by:{dt.entity.custom_device}`) can reach clean.
 */
// Pass 0.8 — metric-less custom_device list/topology idiom (dashboard variables).
// `fetch dt.entity.custom_device | <[AWS] tag / customProperties filters> |
// summarize <v> = collectArray(id)` (or `| fields region`). No metric key → no
// service to disambiguate custom_device, so the fetch pass leaves it classic and
// the variable silently returns nothing. Reviewer-confirmed rebuild: query ALL
// AWS nodes via `smartscapeNodes "AWS*"` and read tags/region as native fields.
// ~23 dashboards on the corpus use this shape for their $custom_device_ids /
// $region variables. Scoped to metric-less, [AWS]-tagged custom_device lists.
function rewriteCustomDeviceTopologyList(
  input: string,
  transforms: Transform[],
  warnings: Warning[]
): string {
  if (!/\bfetch\s+`?dt\.entity\.custom_device`?/.test(input)) return input;
  if (/(?:dt\.|builtin:|ext:)?cloud\.aws\.[a-z0-9_]+\./.test(input)) return input; // metric query → other passes
  if (!/\[AWS\]|customProperties/.test(input)) return input; // not clearly an AWS resource list

  let out = input.replace(/\bfetch\s+`?dt\.entity\.custom_device`?/g, 'smartscapeNodes "AWS*"');
  // tag string-match filters → tags:aws record-key filter:
  //   (matchesValue|in)(tags, concat("[AWS]<Key>:", <expr>)) → in(`tags:aws`[<Key>], array(<expr>))
  out = out.replace(
    /\b(?:matchesValue|in)\(\s*tags\s*,\s*concat\(\s*"\[AWS\]([^:"]+):"\s*,\s*([^()]+?)\)\s*\)/g,
    (_full, key: string, expr: string) => `in(\`tags:aws\`[${canonicalTagKey(key)}], array(${expr.trim()}))`
  );
  // customProperties[REGION*] (bare) → the native aws.region field.
  out = out.replace(/\bcustomProperties\s*\[\s*[A-Za-z_]*REGION[A-Za-z_]*\s*\]/g, 'aws.region');
  // resource-name accessors → the native `name` field.
  out = out.replace(/\bentityName\(\s*`?dt\.entity\.custom_device`?\s*\)/g, 'name');
  out = out.replace(/`?dt\.entity\.custom_device`?\.name\b/g, 'name');

  if (out === input) return input;
  transforms.push({
    kind: 'entity-dim',
    before: 'fetch dt.entity.custom_device (metric-less list)',
    after: 'smartscapeNodes "AWS*" + tags:aws / aws.region',
    detail: 'custom_device topology-list idiom → smartscapeNodes "AWS*" (no metric to disambiguate a single node type)',
  });
  if (/dt\.entity\.custom_device/.test(out)) {
    warnings.push({
      kind: 'entity-relationship-traversal',
      text: 'Converted a custom_device topology-list to smartscapeNodes "AWS*"; verify any remaining dt.entity.custom_device references by hand.',
      reference: SKILL_REFS.specialCases,
    });
  }
  return out;
}

function rewriteCustomDeviceViaService(
  input: string,
  transforms: Transform[],
  warnings: Warning[],
  ctx: FetchContext
): string {
  if (!/\bdt\.entity\.custom_device\b/.test(input)) return input;

  // Resolve the node type: an explicit entity.type filter wins (most specific),
  // else the service segment of the query's metric key.
  let nodeType: string | undefined;
  let service: string | undefined;
  let how = '';
  const typeFilter = CUSTOM_DEVICE_ENTITY_TYPE_RE.exec(input);
  if (typeFilter) {
    const resolved = nodeTypeForCustomDeviceType(typeFilter[1]!);
    if (resolved) {
      nodeType = resolved;
      how = `entity.type "${typeFilter[1]}"`;
      service = /^cloud:aws:([a-z0-9_]+)/.exec(typeFilter[1]!)?.[1];
    }
  }
  if (!nodeType) {
    const svc = serviceFromClassicKeyInQuery(input);
    const resolved = svc ? nodeTypeForMetricService(svc) : undefined;
    if (svc && resolved) {
      nodeType = resolved;
      service = svc;
      how = `metric service "${svc}"`;
    }
  }
  if (!nodeType) return input; // unresolved → downstream emits the not-planned warning

  const dim = smartscapeDimForNodeType(nodeType);
  CUSTOM_DEVICE_FETCH_FILTER_RE.lastIndex = 0;
  let out = input.replace(CUSTOM_DEVICE_FETCH_FILTER_RE, () => `smartscapeNodes ${nodeType}`);
  out = out.replace(BARE_FETCH_CUSTOM_DEVICE_RE, () => `smartscapeNodes ${nodeType}`);
  // Leave the dimension alone inside a classicEntitySelector that is staying
  // classic. `in(dt.smartscape.X, classicEntitySelector(…))` matches a
  // Smartscape id against classic entity ids: it parses and returns nothing.
  // EXJ AWS Lambda hit this on 19 tiles — its selectors are built with
  // concat(), so pass 1.5 cannot translate them and they stay classic.
  const selectorRegions = findSurvivingSelectorRegions(out);
  out = out.replace(CUSTOM_DEVICE_REF_RE, (m, ...rest) => {
    const offset = rest[rest.length - 2] as number;
    if (isInsideRegion(offset, selectorRegions)) return m;
    return m.startsWith('`') ? '`' + dim + '`' : dim;
  });
  if (out === input) return input;

  ctx.sourceSmartscapeType = nodeType;
  if (/\bsmartscapeNodes\b/.test(out) && !/\bsmartscapeNodes\b/.test(input)) ctx.didRewriteFetch = true;
  transforms.push({
    kind: 'entity-dim',
    before: 'dt.entity.custom_device',
    after: dim,
    detail: `custom_device disambiguated via ${how} → ${nodeType}`,
  });

  const caveats: string[] = [];
  if (service && isMultiNodeService(service)) {
    caveats.push(
      `${service} emits metrics under multiple node types ` +
        `(${MULTI_NODE_SERVICES[service]!.join(', ')}); defaulted to ${nodeType} ` +
        `(most-populated grain) — confirm it's the intended one`
    );
  }
  if (/accessible_by|aws_credentials/.test(out)) {
    caveats.push(
      `the query still traverses the classic credential/account relationship ` +
        `(accessible_by / aws_credentials); the Smartscape account join differs — review separately`
    );
  }
  if (caveats.length > 0) {
    warnings.push({
      kind: 'custom-device-disambiguated',
      text: `Classic dt.entity.custom_device disambiguated to ${nodeType} via ${how}. ` + caveats.join('; ') + '.',
      match: 'dt.entity.custom_device',
    });
  }
  return out;
}

// The classic ALB and NLB entity types both become AWS_ELASTICLOADBALANCINGV2_LOADBALANCER,
// which holds every v2 load balancer: on nic55601 4,885 application, 1,408 network
// and 2 gateway. A classic ALB list was ALBs only, so the ARN's load balancer type
// keeps it that way. Without it the EA ApplicationCI dropdown gained 67 values
// that exist only on NLBs (2026-10-27).
const ELBV2_KIND_BY_CLASSIC: Record<string, string> = {
  aws_application_load_balancer: 'app',
  'cloud:aws:applicationelb': 'app',
  aws_network_load_balancer: 'net',
};
const ELBV2_KIND_MARK = /\u0002ELBV2:(\w+)\u0002/;

/** Put `| filter contains(aws.arn, ":loadbalancer/<kind>/")` after each marked smartscapeNodes command. */
function insertElbv2KindFilters(input: string, transforms: Transform[]): string {
  let out = input;
  for (let m = ELBV2_KIND_MARK.exec(out); m; m = ELBV2_KIND_MARK.exec(out)) {
    out = out.slice(0, m.index) + out.slice(m.index + m[0].length);
    const filter = `filter contains(aws.arn, ":loadbalancer/${m[1]}/")`;
    // The end of the command: the next pipe or closing bracket at its own depth.
    const mask = codeMask(out);
    let depth = 0;
    let at = out.length;
    for (let i = m.index; i < out.length; i++) {
      if (!mask[i]) continue;
      const ch = out[i]!;
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) { at = i; break; }
        depth--;
      } else if (ch === '|' && depth === 0) { at = i; break; }
    }
    out = out[at] === '|'
      ? `${out.slice(0, at)}| ${filter}\n${out.slice(at)}`
      : `${out.slice(0, at).replace(/\s*$/, '')} | ${filter}${out.slice(at).replace(/^[ \t]*/, '')}`;
    transforms.push({
      kind: 'entity-dim',
      before: 'smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER',
      after: `… | ${filter}`,
      detail: 'the v2 load balancer node type holds ALBs, NLBs and gateway LBs; the classic type was one of them',
    });
  }
  return out;
}

function rewriteFetchEntity(
  input: string,
  transforms: Transform[],
  warnings: Warning[],
  ctx: FetchContext
): string {
  const out = input.replace(FETCH_ENTITY_PATTERN, (full, entityType: string) => {
    // Only restructure AWS entities. Non-AWS `fetch dt.entity.X` stays classic.
    if (entityScope(entityType) === 'non-aws') {
      noteNonAwsEntity(warnings, entityType);
      return full;
    }
    const mapping = classicEntityToSmartscape(entityType);
    if (!mapping || !mapping.smartscapeNodeType) {
      if (mapping?.status === 'not-planned') {
        // NON-blocking, same reasoning as the dim-swap site: the fetch is left
        // classic and keeps working, so this is one reference for a human to
        // revisit, not grounds for rebuilding the whole asset by hand.
        warnings.push({
          kind: 'entity-not-planned',
          text:
            `fetch dt.entity.${entityType} — this entity has no Smartscape replacement ` +
            `(${mapping.notes ?? 'not planned'}). Left classic — it still runs, but it will need ` +
            `a manual redesign before classic is retired.`,
          reference: SKILL_REFS.specialCases,
          match: full,
        });
      } else {
        warnings.push({
          kind: 'unmapped-entity-type',
          text: `fetch dt.entity.${entityType} — no Smartscape mapping; cannot restructure automatically.`,
          reference: SKILL_REFS.typeMappings,
          match: full,
        });
      }
      return full;
    }
    if (mapping.status === 'ambiguous') {
      warnings.push({
        kind: 'unmapped-entity-type',
        text:
          `fetch dt.entity.${entityType} → smartscapeNodes ${mapping.smartscapeNodeType} ` +
          `(ambiguous; alternatives: ${(mapping.altSmartscapeNodeTypes ?? []).join(', ')}). ` +
          `${mapping.notes ?? ''}`,
        reference: SKILL_REFS.typeMappings,
        match: full,
      });
    }
    ctx.sourceSmartscapeType = mapping.smartscapeNodeType;
    ctx.didRewriteFetch = true;
    transforms.push({
      kind: 'entity-dim',
      before: full,
      after: `smartscapeNodes ${mapping.smartscapeNodeType}`,
      detail: `Situation-3 restructure: pure entity list query`,
    });
    const kind = ELBV2_KIND_BY_CLASSIC[entityType];
    return `smartscapeNodes ${mapping.smartscapeNodeType}${kind ? `\u0002ELBV2:${kind}\u0002` : ''}`;
  });
  return insertElbv2KindFilters(out, transforms);
}

// ─── Pass 1.7: <edge>[dt.entity.X] → references[<edge>.<x>] ───────────────

/**
 * Classic relationship-bracket projection names that appear in `fetch
 * dt.entity.*` pipelines. Listed in the dql-function-migration.md "Classic
 * relationship fields" section.
 */
const RELATIONSHIP_BRACKET_KEYWORDS = [
  'belongs_to',
  'runs',
  'runs_on',
  'instance_of',
  'clustered_by',
  'contains',
  'monitors',
  'calls',
  'manages',
  'is_part_of',
  'is_attached_to',
  'balanced_by',
  'balances',
  'accessible_by',
  'uses',
  'sends_to',
  'receives_from',
  'propagates_to',
];

const RELATIONSHIP_BRACKET_PROJECTION_RE = new RegExp(
  `\\b(${RELATIONSHIP_BRACKET_KEYWORDS.join('|')})\\[\\s*\`?dt\\.entity\\.([\\w:]+)\`?\\s*\\]`,
  'g'
);

/**
 * Returns the classic entity type of the first `lookup [fetch dt.entity.<X>]`
 * subquery whose X is NOT Smartscape-mapped, or `null` if none. Used by the
 * top-level rewriter to detect classic-only lookup chains it can't safely
 * translate (see `rewriteDql` pre-pass for the full rationale).
 */
function findNotPlannedLookupSource(input: string): string | null {
  const re = /\blookup\s*\[\s*fetch\s+`?dt\.entity\.([\w:]+)`?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const entityType = m[1]!;
    const mapping = classicEntityToSmartscape(entityType);
    if (!mapping || mapping.status === 'not-planned' || !mapping.smartscapeNodeType) {
      return entityType;
    }
  }
  return null;
}

/**
 * Find text regions corresponding to `lookup [ fetch dt.entity.<X> ... ]`
 * subqueries whose source X is NOT Smartscape-mapped (e.g. `custom_device`,
 * `host_group`, `process_group` — all `not-planned`). Inside such a region,
 * the surrounding context is still classic, so rewriting a relationship
 * bracket to `references[...]` produces invalid DQL — `references[...]` is a
 * Smartscape-only construct.
 *
 * Returns the half-open `[start, end)` byte spans of those regions so callers
 * can skip rewrites whose match falls inside any of them.
 *
 * NOTE: with the top-level pre-pass in `rewriteDql` now bailing out of any
 * query containing a not-planned-lookup chain, this function's per-pass
 * region check is technically dead code. Keeping it as a defense-in-depth
 * guard in case the pre-pass misses an edge case (e.g. lookup syntax that
 * doesn't match `findNotPlannedLookupSource`'s regex).
 */
/**
 * Spans covering an `in(<dim>, classicEntitySelector(…))` call that is STILL
 * classic at this point in the pipeline.
 *
 * Pass 1.5 translates the selectors it can parse. What survives — a selector
 * built with `concat(...)`, or one whose predicates have no equivalent — stays
 * classic on purpose. The generic dim swap must then leave the dimension alone
 * too: `in(dt.smartscape.X, classicEntitySelector(…))` resolves a Smartscape id
 * against classic entity ids, the two never intersect, and the tile silently
 * returns nothing. Verified live on EXJ AWS Lambda, where this shape reached
 * the promote gate across 19 tiles.
 */
function findSurvivingSelectorRegions(input: string): Array<{ start: number; end: number }> {
  const regions: Array<{ start: number; end: number }> = [];
  const re = /\bin\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const start = m.index;
    let d = 0;
    let end = -1;
    // Quote-aware: these selectors are frequently built with
    // concat("type(CUSTOM_DEVICE),tags([AWS]App", …), so parens inside string
    // literals must not move the depth counter or the region ends early and
    // the guard silently misses.
    let quote: string | null = null;
    for (let i = start; i < input.length; i++) {
      const c = input[i]!;
      if (quote) {
        if (c === '\\') { i++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '(') d++;
      else if (c === ')') {
        d--;
        if (d === 0) { end = i + 1; break; }
      }
    }
    if (end < 0) continue;
    if (input.slice(start, end).includes('classicEntitySelector')) regions.push({ start, end });
  }
  return regions;
}

function findNonSmartscapeLookupRegions(input: string): Array<{ start: number; end: number }> {
  const regions: Array<{ start: number; end: number }> = [];
  const re = /\blookup\s*\[\s*fetch\s+`?dt\.entity\.([\w:]+)`?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const entityType = m[1]!;
    const mapping = classicEntityToSmartscape(entityType);
    // Skip if the inner fetch type IS Smartscape-mapped — bracket rewrites
    // inside that subquery are fine (its own context is Smartscape).
    if (mapping && mapping.status !== 'not-planned' && mapping.smartscapeNodeType) {
      continue;
    }
    // Walk square brackets to find the matching `]` for this `lookup [`.
    let depth = 1;
    let i = re.lastIndex;
    while (i < input.length && depth > 0) {
      const c = input[i]!;
      if (c === '[') depth++;
      else if (c === ']') depth--;
      i++;
    }
    regions.push({ start: m.index, end: i });
  }
  return regions;
}

function isInsideRegion(
  pos: number,
  regions: Array<{ start: number; end: number }>
): boolean {
  for (const r of regions) {
    if (pos >= r.start && pos < r.end) return true;
  }
  return false;
}

function rewriteRelationshipBrackets(
  input: string,
  transforms: Transform[],
  warnings: Warning[],
  ctx: FetchContext
): string {
  const nonSmartscapeRegions = findNonSmartscapeLookupRegions(input);
  return input.replace(
    RELATIONSHIP_BRACKET_PROJECTION_RE,
    (full, classicEdge: string, targetClassicType: string, offset: number) => {
      // Bug fix (2026-05-14): if this bracket is INSIDE a `lookup [fetch
      // dt.entity.<not-planned-type> ...]` subquery, the surrounding fetch
      // is still classic, so emitting `references[...]` produces a runtime
      // error (`FIELD_DOES_NOT_EXIST: references`). Leave the bracket alone
      // and emit a targeted warning for the user to translate by hand.
      if (isInsideRegion(offset, nonSmartscapeRegions)) {
        warnings.push({
          kind: 'entity-relationship-traversal',
          text:
            `${full} appears inside a \`lookup [fetch dt.entity.<not-planned-type>]\` subquery. ` +
            `references[…] only works on Smartscape sources, so leaving the bracket alone. ` +
            `NOTE: this whole lookup chain (and any downstream \`<prefix>.<field>\` accesses in the ` +
            `outer pipeline) is a classic-only pattern that cannot be auto-translated — it needs ` +
            `manual redesign, typically by replacing the lookup with a direct \`smartscapeNodes ` +
            `<TYPE>\` join.`,
          reference: SKILL_REFS.relationships,
          match: full,
        });
        return full;
      }

    // Relationships to a non-AWS target (K8s cloud_application, kubernetes_*,
    // process_group, host, …) are left classic — those belong to the general
    // migration, not this AWS automation.
    if (entityScope(targetClassicType) === 'non-aws') {
      noteNonAwsEntity(warnings, targetClassicType);
      return full;
    }
    const targetMapping = classicEntityToSmartscape(targetClassicType);
    if (!targetMapping || !targetMapping.smartscapeNodeType) {
      warnings.push({
        kind: 'entity-relationship-traversal',
        text:
          `${classicEdge}[dt.entity.${targetClassicType}] target has no Smartscape mapping. ` +
          `Translate by hand.`,
        reference: SKILL_REFS.relationships,
        match: full,
      });
      return full;
    }
    const targetType = targetMapping.smartscapeNodeType;
    const targetDot = targetType.toLowerCase();

    // Validate against smartscape-edges when source is known. Substitute the
    // correct edge when the classic name doesn't match the actual edge for
    // the (source, target) pair.
    let chosenEdge = classicEdge;
    const validationNotes: string[] = [];
    if (ctx.sourceSmartscapeType) {
      const valid = findEdgesBetween(ctx.sourceSmartscapeType, targetType);
      if (valid.length === 0) {
        validationNotes.push(
          `No edge between (${ctx.sourceSmartscapeType}, ${targetType}) in smartscape-edges.ts; ` +
            `using literal "${classicEdge}" — verify by hand or expand the edge table.`
        );
      } else {
        const direct = valid.find((e) => e.edge === classicEdge);
        if (!direct && valid.length === 1) {
          chosenEdge = valid[0]!.edge;
          validationNotes.push(
            `Classic "${classicEdge}" doesn't match the (${ctx.sourceSmartscapeType}, ${targetType}) ` +
              `edge in smartscape-edges.ts — substituting "${chosenEdge}".`
          );
        } else if (!direct) {
          validationNotes.push(
            `Classic "${classicEdge}" doesn't match smartscape-edges.ts for (${ctx.sourceSmartscapeType}, ${targetType}); ` +
              `candidates: [${valid.map((e) => e.edge).join(', ')}] — pick by hand.`
          );
        }
      }
    } else {
      validationNotes.push(
        `Source type unknown (no preceding fetch dt.entity.*) — using literal "${classicEdge}". Verify edge by hand.`
      );
    }

    const replacement = `references[${chosenEdge}.${targetDot}]`;
    transforms.push({
      kind: 'entity-dim',
      before: full,
      after: replacement,
      detail:
        ctx.sourceSmartscapeType
          ? `relationship projection (source ${ctx.sourceSmartscapeType} → target ${targetType})`
          : `relationship projection (target ${targetType}; source unknown)`,
    });
    for (const note of validationNotes) {
      warnings.push({
        kind: 'entity-relationship-traversal',
        text: note,
        reference: SKILL_REFS.relationships,
      });
    }
    return replacement;
  }
  );
}

// ─── Pass 2.5: entityName / entityAttr → getNodeName / getNodeField ───────

/**
 * True when the operand still names a classic `dt.entity.<type>` that is NOT an
 * in-scope AWS entity. By the time the entityName/entityAttr pass runs, Pass 2
 * has already rewritten every in-scope AWS entity to `dt.smartscape.<type>` —
 * so anything still written `dt.entity.…` is either an explicitly non-AWS
 * entity (APM/K8s/Azure) or an extension/custom type with no Smartscape node at
 * all (`ibmmq:local_queue`, `custom:solace_node`, `storage:dell_powermax`,
 * `sql:postgres_host`). Converting those to getNodeName/getNodeField produces a
 * query against a node type that does not exist. Reviewers reverted exactly
 * these ("conversion broke many non-aws queries" — EDJ-Partner Management).
 */
function argRefsNonAwsEntity(arg: string): boolean {
  const m = new RegExp('dt\\.entity\\.([\\w:]+)').exec(arg);
  return !!m && entityScope(m[1]!) !== 'aws';
}

function rewriteEntityNameAttr(input: string, transforms: Transform[]): string {
  // entityAttr(x, "field") → getNodeField(x, "field"). Must run before
  // entityName replacement so we don't accidentally match Attr's "Name" prefix.
  // Case-insensitive, and with the optional `type:"…"` argument: DQL function
  // names are, and a reviewer found `entityattr(x, "arn", type:"dt.entity.cloud:aws:lambda")`
  // left classic in alert batch-03 (2026-10-08).
  let rewritten = input.replace(
    /\bentityAttr\(\s*([^,)]+?)\s*,\s*("[^"]+")(?:\s*,\s*type:\s*"([^"]+)")?\s*\)/gi,
    (full, arg: string, field: string, typeRef: string | undefined) => {
      // Leave entityAttr on a non-AWS entity classic (matches the untouched entity).
      if (argRefsNonAwsEntity(arg) || (typeRef && entityScope(typeRef.replace(/^dt\.entity\./, '')) === 'non-aws')) return full;
      // The node NAME is not a readable field on Smartscape — it's a function.
      // entityAttr(x, "entity.name" | "name") → getNodeName(x). (Reviewers hit
      // `getNodeField(x,"entity.name")` failing; the name comes from getNodeName.)
      if (field === '"entity.name"' || field === '"name"') {
        const repl = `getNodeName(${arg})`;
        transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: `entityAttr(x, ${field}) → getNodeName(x)` });
        return repl;
      }
      // Classic "tags" maps to the provider-namespaced "tags:aws" record on the
      // new side (verified on tenant — getNodeField(x,"tags") also returns a
      // record, but "tags:aws" is the AWS-scoped, KB-recommended form, and is
      // what Pass 2.55 reads by key). Other fields pass through unchanged.
      const newField = field === '"tags"' ? '"tags:aws"' : field;
      const detail =
        field === '"tags"'
          ? 'entityAttr(x, "tags") → getNodeField(x, "tags:aws") (AWS tag record)'
          : 'entityAttr(x, "f") → getNodeField(x, "f")';
      transforms.push({ kind: 'entity-dim', before: full, after: `getNodeField(${arg}, ${newField})`, detail });
      return `getNodeField(${arg}, ${newField})`;
    }
  );

  // entityName(x) — drop optional `type:"..."` argument per skill rule.
  rewritten = rewritten.replace(
    /\bentityName\(\s*([^,)]+?)(?:\s*,\s*type:\s*"([^"]+)")?\s*\)/gi,
    (full, arg: string, typeRef: string | undefined) => {
      // Leave classic when the entity is non-AWS (named via `type:` or the arg).
      if ((typeRef && entityScope(typeRef) === 'non-aws') || argRefsNonAwsEntity(arg)) return full;
      transforms.push({
        kind: 'entity-dim',
        before: full,
        after: `getNodeName(${arg})`,
        detail: 'entityName(x) → getNodeName(x); type: argument dropped (skill rule)',
      });
      return `getNodeName(${arg})`;
    }
  );

  return rewritten;
}

// ─── Pass 1.56: RDS instance binding ↔ instance-grain metric ──────────────────
//
// Pass 1.55 binds rds custom devices to `dt.smartscape.aws_rds_dbinstance`, but
// for classic `cloud.aws.aurora.*` keys the mapping picks the CLUSTER variant
// (`….By.DBClusterIdentifier`). Those series carry no instance id at all
// (nic55601: CommitLatency cluster variant 82 series, 0 with an instance id;
// instance variant 319, all with one; DMLLatency 70/0 vs 130/130), so the
// binding is null on every series: the alert can't attach to an entity and any
// filter on the node matches nothing. 33 of 999 AWS alerts in lower; reviewers
// fixed two by hand with the instance variant (CWE CommitLatency, CWE DBLoad).
//
// CORRECTION (2026-10-20): the classic aurora custom devices are CLUSTERS
// (names like `…-auroracluster-us-east-1-qa`, across 700+ devices), so the
// faithful grain is the cluster variant bound to `dt.smartscape.aws_rds_dbcluster`
// — not the instance variant used here, which turns a per-cluster alert into a
// per-instance one (CWE CommitLatency: classic 1 row, this 2). It was kept
// because the cluster-level metrics are collected for far fewer clusters (82 in
// lower, vs 700+ classic devices) — cluster binding returned 0 on many alerts
// where classic had data. Which grain to use is an open decision; see the
// needs-review analysis of 2026-10-20.
//
// Only on evidence: when this tenant's inventory shows the instance variant has series.
function alignRdsMetricGrain(input: string, transforms: Transform[], warnings: Warning[], index: RecipeIndex): string {
  const live = index.liveMetrics;
  if (!live || !/dt\.smartscape\.aws_rds_dbinstance\b/.test(input)) return input;
  const keys = [...new Set(input.match(/cloud\.aws\.rds\.[A-Za-z0-9]+\.By\.DBClusterIdentifier\b/g) ?? [])];
  let out = input;
  for (const key of keys) {
    const inst = key.replace(/\.By\.DBClusterIdentifier$/, '.By.DBInstanceIdentifier');
    const n = live.byKey.get(inst) ?? 0;
    if (n <= 0) continue;
    out = out.split(key).join(inst);
    transforms.push({
      kind: 'metric-key',
      before: key,
      after: inst,
      detail: `the query binds the RDS INSTANCE node, and cluster-grain series carry no instance id; using the instance variant (${n} series here)`,
    });
    warnings.push({
      kind: 'dim-variant-override',
      text: `${key} → ${inst}: the classic metric was per DB instance and the query binds dt.smartscape.aws_rds_dbinstance, which the cluster-grain series never carry (${n} instance series on this tenant). Verify the instance grain matches the alert's intent.`,
      match: key,
    });
  }
  return out;
}

// ─── Pass 1.565: pinned ARNs decide cluster vs instance grain ────────────────
//
// Pass 1.52 re-pins a classic id to the resource's ARN. For RDS-family metrics
// the ARN says which grain the classic device was (`…:cluster:…` vs `…:db:…`),
// and a series only carries the ARN of its own grain: cluster ARNs never match
// a `.By.DBInstanceIdentifier` series. EAI DocDB IndexBufferCacheHitRatio
// (alert batch 21 prepare, 2026-10-27) pinned six cluster ARNs on the instance
// variant, so it could never return a row. When every pinned ARN is one grain,
// use that grain's variant (if this tenant has it) and its node dimension.
const RDS_FAMILY_KEY_RE = /cloud\.aws\.(rds|docdb|neptune)\.([A-Za-z0-9_]+)\.By\.(DBInstanceIdentifier|DBClusterIdentifier(?:\.Role)?)(?![A-Za-z0-9_.])/g;
function alignGrainToPinnedArns(input: string, transforms: Transform[], warnings: Warning[], index: RecipeIndex): string {
  const live = index.liveMetrics;
  if (!live || !/\baws\.arn\b/.test(input)) return input;
  const arns = [...input.matchAll(/"arn:aws:rds:[a-z0-9-]+:\d+:(cluster|db):[^"]+"/g)].map((m) => m[1]);
  if (!arns.length) return input;
  const grain = arns.every((g) => g === 'cluster') ? 'cluster' : arns.every((g) => g === 'db') ? 'instance' : null;
  if (!grain) return input;
  let out = input;
  let changed = false;
  out = out.replace(RDS_FAMILY_KEY_RE, (full, svc: string, metric: string, dims: string) => {
    const isCluster = dims.startsWith('DBCluster');
    if ((grain === 'cluster') === isCluster) return full;
    const base = `cloud.aws.${svc}.${metric}.By.`;
    const options = grain === 'cluster' ? ['DBClusterIdentifier', 'DBClusterIdentifier.Role'] : ['DBInstanceIdentifier'];
    const to = options.map((d) => base + d).find((k) => (live.byKey.get(k) ?? 0) > 0);
    if (!to) return full;
    changed = true;
    transforms.push({ kind: 'metric-key', before: full, after: to, detail: `the pinned ARNs are all ${grain === 'cluster' ? 'clusters' : 'DB instances'}` });
    warnings.push({
      kind: 'dim-variant-override',
      text: `${full} → ${to}: the classic resources pinned here are ${grain === 'cluster' ? 'clusters' : 'DB instances'} (their ARNs), and series only carry the ARN of their own grain.`,
      match: full,
    });
    return to;
  });
  if (!changed) return out;
  const [from, to] = grain === 'cluster' ? ['dbinstance', 'dbcluster'] : ['dbcluster', 'dbinstance'];
  return out.replace(new RegExp(String.raw`\bdt\.smartscape\.aws_(rds|docdb|neptune)_${from}\b`, 'g'), (_m, svc: string) => `dt.smartscape.aws_${svc}_${to}`);
}

// ─── Pass 1.57: the variant that covers the resources ────────────────────────
//
// The mapping names ONE `.By.` variant of a metric. The lookup already swaps a
// variant with no series for a populated sibling, but a variant can exist and
// still cover a fraction of the resources. Measured on nic55601 (2026-10-27,
// distinct dt.smartscape_source.id over 3 days):
//   es.CPUUtilization        .By.ClientId.DomainName 8 domains, …DomainName.NodeId 92
//   ecs.CPUUtilization       .By.ClusterName 15, …ClusterName.ServiceName many more
//   apigateway.Latency       .By.ApiName.Method.Resource.Stage 20, …ApiName.Stage 118
// Until 2026-10-27 the inventory was a truncated sample, so the thin variant
// often looked absent and the override picked the broad one by accident;
// reviewers approved those (es NodeId, alert batches 06 and 08).
//
// Swap only to a sibling that the query can use unchanged:
//   - finer: it has every dimension of the mapped variant (the query's split
//     aggregates it back), or
//   - coarser: it lacks only dimensions the query never references;
// and only on evidence, at least twice the entities. Instance vs cluster
// variants are neither, so RDS grain stays with Pass 1.56. Keys this rewrite did
// not choose, and verified recipe-tier keys, are never touched.
const VARIANT_KEY_RE = /cloud\.aws\.[a-z0-9_]+\.[A-Za-z0-9_]+\.By\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*/g;
const recipeKeyCache = new WeakMap<RecipeIndex, Set<string>>();
function recipeNewKeys(index: RecipeIndex): Set<string> {
  let s = recipeKeyCache.get(index);
  if (!s) {
    s = new Set([...index.byClassicId.values()].filter((e) => e.detectedRecipe && e.newDtMetricKey).map((e) => e.newDtMetricKey!));
    recipeKeyCache.set(index, s);
  }
  return s;
}
const keyDims = (key: string): string[] => key.slice(key.indexOf('.By.') + 4).split('.');

function alignMetricCoverage(input: string, transforms: Transform[], warnings: Warning[], index: RecipeIndex): string {
  const entities = index.liveMetrics?.entities;
  if (!entities) return input;
  // Keys this rewrite put in (a transform's `after` can be a whole `avg(<key>)` call).
  const chosen = new Set(transforms.filter((t) => t.kind === 'metric-key').flatMap((t) => t.after.match(VARIANT_KEY_RE) ?? []));
  const recipe = recipeNewKeys(index);
  // The query's code with string contents and metric keys blanked, so a
  // dimension name inside a key (`….By.ClientId.DomainName`) or a filter value
  // is not mistaken for a reference to that dimension.
  const mask = codeMask(input);
  const code = input.split('').map((c, i) => (mask[i] ? c : ' ')).join('').replace(VARIANT_KEY_RE, (k) => ' '.repeat(k.length));
  const references = (dim: string) =>
    [dim, dim.replace(/_/g, ' ')].some((d) => new RegExp(`(?<![A-Za-z0-9_.])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(code));
  let out = input;
  for (const key of new Set(input.match(VARIANT_KEY_RE) ?? [])) {
    if (!chosen.has(key) || recipe.has(key)) continue;
    const own = entities.get(key) ?? 0;
    const dims = keyDims(key);
    const used = dims.filter(references);
    let best: { key: string; n: number; dims: number; finer: boolean } | undefined;
    for (const s of index.liveMetrics!.byBase.get(metricBase(key)) ?? []) {
      if (s === key) continue;
      const sd = keyDims(s);
      const finer = dims.every((d) => sd.includes(d));
      const coarser = sd.every((d) => dims.includes(d)) && used.every((d) => sd.includes(d));
      if (!finer && !coarser) continue;
      const n = entities.get(s) ?? 0;
      if (n < 2 || n < 2 * own) continue;
      if (!best || n > best.n || (n === best.n && sd.length < best.dims)) best = { key: s, n, dims: sd.length, finer };
    }
    if (!best) continue;
    const re = new RegExp(`${key.replace(/\./g, '\\.')}(?![A-Za-z0-9_]|\\.[A-Za-z0-9_])`, 'g');
    out = out.replace(re, best.key);
    const how = best.finer
      ? 'the same metric at a finer grain, which the query aggregates back to its split'
      : `the same metric without dimension(s) the query never uses (${dims.filter((d) => !keyDims(best!.key).includes(d)).join(', ')})`;
    transforms.push({ kind: 'metric-key', before: key, after: best.key, detail: `covers ${best.n} resources here vs ${own}` });
    warnings.push({
      kind: 'dim-variant-override',
      text: `${key} → ${best.key}: on this tenant the mapped variant covers ${own} resource(s) and this one ${best.n} — ${how}. Verify the threshold still means the same at this grain.`,
      match: key,
    });
  }
  return out;
}

// ─── Pass 2.52: a node's name inside a timeseries → the metric's name dim ────
//
// Classic `entityName(dt.entity.custom_device)` in a timeseries filter becomes
// `getNodeName(dt.smartscape.<type>)` (Pass 2.5). Inside the timeseries command
// that is a lookup over every node of the type, and Grail stops it on longer
// windows: "The IN keyword's subquery read too much data" (nic55601 2026-10-27:
// CBS / DYS RDS DatabaseConnections and EDK Lambda Errors run at 1h and 2h, fail
// at 24h — the review notebooks' default — and at 7 days). 141 of 1,046 lower
// AWS alerts read a node name there. Reviewers replaced it with the metric's
// own dimension (CBS `DBInstanceIdentifier`, EPI `ClusterName`: "cheaper filter").
//
// The series carry the resource's name as a dimension, and it IS the node name.
// Measured per type over 1h of series (node name == dimension, of series with a
// node): every one for the types below; where the node had no name (OpenSearch
// 33 of 90, Glue 6 of 76, DocDB cluster all 168) the dimension still has the
// resource name, so the classic filter works again. Kinesis streams are left
// out: their node name is the ARN, the dimension the bare stream name.
const NAME_DIMENSION: Record<string, { keyDim: string; column: string }> = {
  aws_lambda_function: { keyDim: 'FunctionName', column: 'FunctionName' },
  aws_redshift_cluster: { keyDim: 'ClusterIdentifier', column: 'ClusterIdentifier' },
  aws_sqs_queue: { keyDim: 'QueueName', column: 'QueueName' },
  aws_msk_cluster: { keyDim: 'Cluster_Name', column: '`Cluster Name`' },
  aws_rds_dbinstance: { keyDim: 'DBInstanceIdentifier', column: 'DBInstanceIdentifier' },
  aws_rds_dbcluster: { keyDim: 'DBClusterIdentifier', column: 'DBClusterIdentifier' },
  aws_docdb_dbcluster: { keyDim: 'DBClusterIdentifier', column: 'DBClusterIdentifier' },
  aws_dynamodb_table: { keyDim: 'TableName', column: 'TableName' },
  aws_kinesisanalyticsv2_application: { keyDim: 'Application', column: 'Application' },
  aws_mwaa_environment: { keyDim: 'Environment', column: 'Environment' },
  aws_glue_job: { keyDim: 'JobName', column: 'JobName' },
  aws_kafkaconnect_connector: { keyDim: 'ConnectorName', column: 'ConnectorName' },
  aws_amazonmq_broker: { keyDim: 'Broker', column: 'Broker' },
  aws_elasticache_cachecluster: { keyDim: 'CacheClusterId', column: 'CacheClusterId' },
  aws_ecs_cluster: { keyDim: 'ClusterName', column: 'ClusterName' },
  aws_athena_workgroup: { keyDim: 'WorkGroup', column: 'WorkGroup' },
  aws_apigateway_restapi: { keyDim: 'ApiName', column: 'ApiName' },
  aws_sns_topic: { keyDim: 'TopicName', column: 'TopicName' },
  aws_stepfunctions_statemachine: { keyDim: 'StateMachineArn', column: 'StateMachineArn' },
  aws_opensearchservice_domain: { keyDim: 'DomainName', column: 'DomainName' },
  // Not the node name: the CLASSIC name. Classic ALB/NLB entities are named
  // `app/<name>/<id>`, which is the LoadBalancer dimension; the node is named
  // `<name>`. sfz80352 2026-12-15: 4 alerts compare with "app/…" literals.
  aws_elasticloadbalancingv2_loadbalancer: { keyDim: 'LoadBalancer', column: 'LoadBalancer' },
};
const NODE_NAME_READ =
  /getNodeName\(\s*`?dt\.smartscape\.([a-z0-9_]+)`?\s*\)|getNodeField\(\s*`?dt\.smartscape\.([a-z0-9_]+)`?\s*,\s*"name"\s*\)/g;

function rewriteNodeNameInTimeseries(input: string, original: string, transforms: Transform[]): string {
  // Only names this translation introduced; an author's own getNodeName stays.
  if (/getNode(?:Name|Field)\s*\(/.test(original)) return input;
  let out = input;
  // Last command first, so earlier offsets stay valid.
  for (const cmd of timeseriesCommands(out).reverse()) {
    const body = out.slice(cmd.start, cmd.end);
    const keys = body.match(VARIANT_KEY_RE) ?? [];
    if (!keys.length) continue;
    const mask = codeMask(body);
    const next = body.replace(NODE_NAME_READ, (m: string, a: string | undefined, b: string | undefined, at: number) => {
      const d = NAME_DIMENSION[(a ?? b)!];
      if (!d || !mask[at]) return m;
      if (!keys.every((k) => keyDims(k).includes(d.keyDim))) return m;
      transforms.push({
        kind: 'entity-dim',
        before: m,
        after: d.column,
        detail: 'node name read inside the timeseries → the series’ own name dimension (same value; no node lookup)',
      });
      return d.column;
    });
    if (next !== body) out = out.slice(0, cmd.start) + next + out.slice(cmd.end);
  }
  return out;
}

// After the timeseries there is no LoadBalancer column unless the split has it,
// so a load balancer's classic name (`app/<name>/<id>`) comes from its ARN
// (`…:loadbalancer/app/<name>/<id>`). Only where the query compares against that
// classic form: elsewhere the node name serves (contains "cuw" matches both).
// sfz80352 BBT 5XX Increase: classic 17 series, node name 0, this 12.
const ELB_NAME_READ =
  /getNodeName\(\s*`?dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer`?\s*\)|getNodeField\(\s*`?dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer`?\s*,\s*"name"\s*\)/g;

function rewriteClassicElbName(input: string, original: string, transforms: Transform[]): string {
  if (/getNode(?:Name|Field)\s*\(/.test(original)) return input;
  if (!/"\*?(?:app|net)\//.test(input)) return input;
  const cmds = timeseriesCommands(input);
  const mask = codeMask(input);
  return input.replace(ELB_NAME_READ, (m: string, at: number) => {
    if (!mask[at] || cmds.some((c) => at >= c.start && at < c.end)) return m;
    const after = 'splitString(getNodeField(dt.smartscape.aws_elasticloadbalancingv2_loadbalancer, "aws.arn"), "loadbalancer/")[1]';
    transforms.push({
      kind: 'entity-dim',
      before: m,
      after,
      detail: 'the query compares with the classic load balancer name (app/<name>/<id>); the node name is <name>, the ARN ends in the classic one',
    });
    return after;
  });
}

// ─── Pass 2.51: management-zone attribute filter → the zones' tag filters ────
//
// Classic alerts scope to a zone by reading the entity's zone list:
//   filter: { matchesPhrase(entityAttr(dt.entity.custom_device, "managementZones"), "CPN") }
// After Pass 2.5 that is `getNodeField(<node>, "managementZones")` — a field the
// new AWS nodes do not have (nic55601: 0 of 14,990 EC2 nodes), so the filter
// matches nothing. 15 of 999 AWS alerts in lower; reviewers replaced it by hand
// in alert batches 06–07 (CPN EC2, CPN Kafka, CPN ELB ×2).
//
// The zone NAME says what it selects (`<APP> : <name> : <ENV>`, see mz-name.ts),
// so decode it: the app becomes the ApplicationCI tag, a full name's last part
// the env tag. A partial phrase covers every zone it is a phrase of, so "CPN"
// is the app alone — the filter the reviewers wrote by hand (CPN EC2: classic 9
// rows, reviewer 100, ours 100). Inside a timeseries command the target is the
// enriched metric dimensions (`aws.tags.applicationci`); elsewhere, the node's
// own tag record. Names outside the convention fall back to the zone rules
// `discover-management-zones` downloaded (the union of the zones whose name
// matches the phrase); if neither works the filter is left alone, and the lint
// rule `management-zone-on-node` keeps it blocked.
function phraseTokens(s: string): string[] {
  return (s.match(/[A-Za-z0-9]+/g) ?? []).map((t) => t.toLowerCase());
}
function zoneMatchesPhrase(zone: string, phrase: string): boolean {
  const z = phraseTokens(zone), p = phraseTokens(phrase);
  if (!p.length) return false;
  for (let i = 0; i + p.length <= z.length; i++) if (p.every((t, j) => z[i + j] === t)) return true;
  return false;
}

function rewriteManagementZoneAttrFilters(input: string, transforms: Transform[], warnings: Warning[], mzTags: MzTagIndex | undefined): string {
  if (!/managementZones/.test(input)) return input;
  const cmds = timeseriesCommands(input);
  const inTimeseries = (at: number) => cmds.some((c) => at >= c.start && at < c.end);
  return input.replace(
    /\bmatchesPhrase\(\s*getNodeField\(\s*([^,()]+?)\s*,\s*"managementZones"\s*\)\s*,\s*"([^"]+)"\s*\)/g,
    (full, dim: string, phrase: string, offset: number) => {
      let repl: string | undefined;
      let how: string;
      // Metric dimensions only exist on a converted (new-key) metric.
      const metricDims = inTimeseries(offset) && NEW_KEY_RE.test(input);
      const decoded = decodeZoneName(phrase);
      if (decoded) {
        repl = `(${metricDims ? zoneMetricFilter(decoded) : zoneNodeFilter(dim, decoded)})`;
        how = `decoded from the zone name: app ${decoded.app}${decoded.env ? `, env ${decoded.env}` : ' (every environment — the phrase names no env)'}`;
      } else {
        const zones = mzTags ? [...mzTags.keys()].filter((z) => zoneMatchesPhrase(z, phrase)) : [];
        if (!zones.length || !metricDims) return full;
        repl = `(${unionFilter(zones.map((z) => mzFilterExpression(mzTags!.get(z)!)))})`;
        how = `"${phrase}" is not an <APP> : <name> : <ENV> name; used the tag rules of the ${zones.length} zone(s) it matches (${zones.join('; ')})`;
      }
      transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: `management zones are not on the new AWS nodes — ${how}` });
      warnings.push({
        kind: 'classic-selector-note',
        text:
          `Management-zone filter "${phrase}" rewritten as a tag filter (${how}). Zones don't exist on the new AWS ` +
          `nodes; verify the scope, especially for resources missing the ApplicationCI/env tags.`,
        match: full,
      });
      return repl;
    }
  );
}

// ─── Pass 2.55: classic tag value-extraction idiom → direct record read ───
//
// The dominant classic AWS tag-read idiom string-parses the serialized tags to
// pull one tag's value:
//   splitString(splitString(toString(<src>), "[AWS]<Key>:")[1], "\"")[0]
// where <src> holds the tags — either a fieldsAdd var or, after Pass 2.5, an
// inline getNodeField(x,"tags:aws") (a RECORD). The `[AWS]` prefix is optional
// (some dashboards split on a bare "<Key>:"). The string-parse silently yields
// empty against the new record shape, so collapse the whole expression to a
// direct key read: <src>[<Key>]. Case is preserved from the classic key, which
// matches the AWS tag key on the record.
const TAG_EXTRACT_RE =
  /splitString\(\s*splitString\(\s*toString\(\s*((?:[A-Za-z_]\w*)|(?:getNodeField\([^)]*\)))\s*\)\s*,\s*"(\[AWS\])?([^:"\]]+):"\s*\)\s*\[\s*1\s*\]\s*,\s*"\\?""\s*\)\s*\[\s*0\s*\]/g;

function rewriteTagExtraction(input: string, transforms: Transform[]): string {
  // AWS-ONLY. The classic split idiom is how you read a tag off ANY classic
  // entity (service, host, span…), where `tags` is a string array — there the
  // idiom is correct and must stay. Only the AWS side became a `tags:aws`
  // RECORD that supports `tags[key]`. Rewriting a span/service tag read broke
  // tiles for reviewers ("no need to modify the tags query for spans, it broke
  // the data" — EHL Offer Engine; "tiles grabbed tags but then kept regular
  // filters against tags" — FBS Monitoring Overview).
  //
  // A source is AWS when it IS a smartscape node field read, or when it is a
  // variable assigned from one. Earlier passes have already converted AWS
  // entity reads to getNodeField(dt.smartscape.…); non-AWS ones still read
  // entityAttr(dt.entity.…), so this test cleanly separates them.
  const awsVars = new Set<string>();
  const assignRe = new RegExp('\\b([A-Za-z_]\\w*)\\s*=\\s*[^=]*?getNodeField\\(\\s*`?dt\\.smartscape\\.', 'g');
  for (let m = assignRe.exec(input); m; m = assignRe.exec(input)) awsVars.add(m[1]!);

  return input.replace(TAG_EXTRACT_RE, (full, varName: string, awsPrefix: string | undefined, key: string) => {
    const isDirectNodeRead = varName.startsWith('getNodeField');
    // The literal [AWS] prefix is itself an unambiguous AWS tag marker;
    // classic span/service tag reads carry no prefix (plain "applicationci:").
    if (!isDirectNodeRead && !awsVars.has(varName) && !awsPrefix) return full;
    const repl = `${varName}[${canonicalTagKey(key)}]`;
    transforms.push({
      kind: 'entity-dim',
      before: full,
      after: repl,
      detail: `classic tag string-parse → record read ${repl} (tags:aws by key)`,
    });
    return repl;
  });
}

// ─── Pass 2.56: region-derivation idiom → the aws.region field ────────────
//
// Every AWS Smartscape node carries `aws.region`. Classic dashboards derived the
// region indirectly — most commonly from the custom-device custom properties:
//   entityAttr(x, "customProperties")[REGION_NAME]   (Pass 2.5 → getNodeField(x,"customProperties")[REGION_NAME])
// which returns null on the new side. Collapse any such customProperties region
// read to a direct `getNodeField(x, "aws.region")`. (Verified in reviewer fixes
// on DWR/FBS/EIF: "we can simply use aws.region … on new AWS metrics".)
const CUSTOM_PROP_REGION_RE =
  /getNodeField\(\s*([^,()]+?)\s*,\s*"customProperties"\s*\)\s*\[\s*([A-Za-z_]*REGION[A-Za-z_]*)\s*\]/gi;
// A lookup-prefixed customProperties region read: `device.customProperties[REGION_NAME]`.
// The `device.` prefix comes from a `lookup […], sourceField:<node>, …, prefix:"device."`,
// so the node's region is getNodeField(<node>, "aws.region"). customProperties isn't
// selected by the lookup (so it reads null) — repoint to the node's aws.region.
const LOOKUP_PREFIX_RE =
  /lookup\s*\[[^\]]*\]\s*,\s*sourceField\s*:\s*([^\s,]+)\s*,[^|]*?prefix\s*:\s*"([^".]+)\."/g;
const PREFIX_PROP_REGION_RE =
  /\b([A-Za-z_]\w*)\.customProperties\s*\[\s*([A-Za-z_]*REGION[A-Za-z_]*)\s*\]/gi;

// The same read written as a parse of the stringified properties:
//   | parse toString(customProperties), "LD 'REGION_NAME' LD DQS:region"
// About 700 uses in the downloaded dashboards; it is how the EA dashboards build
// their Region dropdown. The properties come from a var bound to
// getNodeField(<node>, "customProperties"), that call inline, or the node's own
// field in an AWS node list. nic55601 (2026-10-28): 0 of 48,488 ECS, Lambda and
// ELBv2 nodes carry customProperties, all carry aws.region; the EA AWS Services
// Usage Region dropdown went from one null to classic's us-east-1, us-east-2.
const CUSTOM_PROP_ASSIGN_RE = /\b([A-Za-z_]\w*)\s*=\s*getNodeField\(\s*([^,()]+?)\s*,\s*"customProperties"\s*\)/g;
const CUSTOM_PROP_REGION_PATTERN = String.raw`\s*,\s*"\s*LD\s*'[A-Za-z_]*REGION[A-Za-z_]*'\s*LD\s+DQS\s*:\s*([A-Za-z_]\w*)\s*"`;

function rewriteCustomPropertiesRegionParse(input: string, transforms: Transform[]): string {
  // Each source: the parse it matches, and the region read from its captures (the last capture is the column name).
  const sources: Array<[RegExp, (caps: string[]) => string]> = [];
  const bound = new Map<string, string>();
  for (const m of input.matchAll(CUSTOM_PROP_ASSIGN_RE)) bound.set(m[1]!, m[2]!.trim());
  for (const [v, dim] of bound) {
    sources.push([new RegExp(String.raw`\|\s*parse\s+toString\(\s*${escapeRegExp(v)}\s*\)` + CUSTOM_PROP_REGION_PATTERN, 'g'), () => regionRead(dim)]);
  }
  sources.push([
    new RegExp(String.raw`\|\s*parse\s+toString\(\s*getNodeField\(\s*([^,()]+?)\s*,\s*"customProperties"\s*\)\s*\)` + CUSTOM_PROP_REGION_PATTERN, 'g'),
    (caps) => regionRead(caps[0]!.trim()),
  ]);
  if (!bound.has('customProperties') && listsAwsNodesOnly(input)) {
    sources.push([new RegExp(String.raw`\|\s*parse\s+toString\(\s*customProperties\s*\)` + CUSTOM_PROP_REGION_PATTERN, 'g'), () => regionRead(OWN_NODE)]);
  }
  let out = input;
  for (const [re, read] of sources) {
    out = out.replace(re, (full, ...groups) => {
      const caps = groups.slice(0, -2) as string[];
      const name = caps[caps.length - 1]!;
      const repl = `| fieldsAdd ${name} = ${read(caps)}`;
      transforms.push({ kind: 'entity-dim', before: full.trim(), after: repl, detail: 'region parsed from customProperties → aws.region field (new AWS nodes carry no customProperties)' });
      return repl;
    });
  }
  return out;
}

function rewriteAwsRegionField(input: string, transforms: Transform[]): string {
  let out = input.replace(CUSTOM_PROP_REGION_RE, (full, arg: string) => {
    const repl = `getNodeField(${arg}, "aws.region")`;
    transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: 'region from customProperties → aws.region field (carried on every AWS node)' });
    return repl;
  });
  out = rewriteCustomPropertiesRegionParse(out, transforms);

  // Map lookup prefixes → their source node, then repoint <prefix>.customProperties[REGION].
  const prefixNode = new Map<string, string>();
  for (let m = LOOKUP_PREFIX_RE.exec(out); m; m = LOOKUP_PREFIX_RE.exec(out)) prefixNode.set(m[2]!, m[1]!);
  if (prefixNode.size > 0) {
    out = out.replace(PREFIX_PROP_REGION_RE, (full, prefix: string) => {
      const node = prefixNode.get(prefix);
      if (!node || !/^dt\.smartscape\./.test(node)) return full; // only when the prefix maps to a smartscape node
      const repl = `getNodeField(${node}, "aws.region")`;
      transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: `region from ${prefix}.customProperties (lookup prefix) → node aws.region` });
      return repl;
    });
  }
  return out;
}

// ─── Pass 2.58: ARN-split idioms → the denormalized aws.* fields ──────────
//
// An ARN is `arn:aws:<svc>:<region>:<account>:<resource>`, so `splitString(arn,
// ":")[3]` is definitionally the region and `[4]` the account id. Classic
// dashboards derive both that way from `<v> = entityAttr(x,"arn")` (Pass 2.5 →
// getNodeField(x,"arn")). On the new side `arn` reads null (the field is
// `aws.arn`), so the split yields nothing — replace `splitString(<arn>,":")[3|4]`
// with the denormalized `getNodeField(<node>, "aws.region" | "aws.account.id")`
// (both carried on every AWS node — tenant-probed). Handles the inline
// getNodeField(node,"arn") form and a named var traced within the query.
const ARN_SPLIT_FIELD: Record<string, string> = { '3': 'aws.region', '4': 'aws.account.id' };
const ARN_VAR_ASSIGN_RE = /\b(\w+)\s*=\s*getNodeField\(\s*([^,()]+?)\s*,\s*"arn"\s*\)/g;
const ARN_SPLIT_INLINE_RE =
  /splitString\(\s*getNodeField\(\s*([^,()]+?)\s*,\s*"arn"\s*\)\s*,\s*":"\s*\)\s*\[\s*([34])\s*\]/g;
const ARN_SPLIT_VAR_RE = /splitString\(\s*(\w+)\s*,\s*":"\s*\)\s*\[\s*([34])\s*\]/g;

function rewriteArnRegion(input: string, transforms: Transform[]): string {
  // Map each arn-holding var to the node it was read from.
  const arnVarNode = new Map<string, string>();
  for (let m = ARN_VAR_ASSIGN_RE.exec(input); m; m = ARN_VAR_ASSIGN_RE.exec(input)) {
    arnVarNode.set(m[1]!, m[2]!);
  }

  const note = (full: string, node: string, idx: string): string => {
    const field = ARN_SPLIT_FIELD[idx]!;
    const repl = `getNodeField(${node}, "${field}")`;
    transforms.push({
      kind: 'entity-dim',
      before: full,
      after: repl,
      detail: `parsed from ARN ([${idx}]) → ${field} field (denormalized on every AWS node)`,
    });
    return repl;
  };

  // Inline: splitString(getNodeField(node,"arn"), ":")[3|4]
  let out = input.replace(ARN_SPLIT_INLINE_RE, (full, node: string, idx: string) => note(full, node, idx));
  // Via a traced arn var: splitString(<arnVar>, ":")[3|4]. Record which vars we
  // free (their ARN-parse use is gone) — only those are removal candidates.
  const freed = new Set<string>();
  out = out.replace(ARN_SPLIT_VAR_RE, (full, varName: string, idx: string) => {
    const node = arnVarNode.get(varName);
    if (!node) return full;
    freed.add(varName);
    return note(full, node, idx);
  });

  // Clean up an arn var we just freed: if replacing its region parse left it
  // unreferenced AND its assignment is a STANDALONE `| fieldsAdd <var> =
  // getNodeField(...,"arn")` stage, drop the stage (arn reads null on the new
  // side → a dead column). Only vars freed above are eligible, so an arn field
  // that was already dead in the classic (and the reviewer kept) is preserved.
  // Multi-assign stages are left alone (too fiddly to split).
  for (const v of freed) {
    // Only the STANDALONE `| fieldsAdd v = getNodeField(...,"arn")` stage (followed
    // by another stage or end — not a comma, which would be a multi-assign).
    const standalone = new RegExp(
      `\\s*\\|\\s*fieldsAdd\\s+${escapeRegExp(v)}\\s*=\\s*getNodeField\\([^()]*,\\s*"arn"\\)(?=\\s*\\||\\s*$)`
    );
    const without = out.replace(standalone, '');
    if (without === out) continue; // no standalone assignment (e.g. multi-assign) → keep
    // Dead only if v isn't referenced anywhere in the remainder.
    if (new RegExp(`\\b${escapeRegExp(v)}\\b`).test(without)) continue;
    out = without;
    transforms.push({
      kind: 'entity-dim',
      before: `| fieldsAdd ${v} = getNodeField(x, "arn")`,
      after: '(removed)',
      detail: 'removed now-unused arn field (its only consumer was the region parse, now aws.region)',
    });
  }
  return out;
}

// ─── Pass 2.59: generic AWS field renames (getNodeField field arg) ────────
//
// Fields renamed/namespaced on the new AWS node schema (tenant-probed on
// nic55601): bare `arn` reads null — the ARN is on `aws.arn`; the classic VPC
// name field is now `aws.vpc.id`. Runs AFTER the ARN-split pass so region/account
// derivations still find the `"arn"` field first.
const GETNODEFIELD_RENAME: Record<string, string> = {
  arn: 'aws.arn',
  awsVpcName: 'aws.vpc.id',
};
function rewriteAwsFieldRenames(input: string, transforms: Transform[]): string {
  const out = input.replace(
    /getNodeField\(\s*([^,()]+?)\s*,\s*"([^"]+)"\s*\)/g,
    (full, arg: string, field: string) => {
      const nf = GETNODEFIELD_RENAME[field];
      if (!nf) return full;
      const repl = `getNodeField(${arg}, "${nf}")`;
      transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: `field "${field}" → "${nf}" (new AWS node schema)` });
      return repl;
    }
  );
  return renameOwnArnField(out, transforms);
}

/**
 * The same rename for a node list's own field: `parse arn, …` in the EIF and CMT
 * Lambda dropdowns. nic55601: 36 of 36 EIF Lambda nodes have aws.arn, none has
 * arn. Every reference changes together, so later uses of the column still
 * line up; a query that assigns its own `arn` is left alone.
 *
 * Inside a `lookup [smartscapeNodes AWS_X …]` body too (the Prod region-failover
 * dashboards take the region from `splitString(arn, ":")[3]` there), unless the
 * lookup hands `arn` itself back to the outer query.
 */
function renameOwnArnField(input: string, transforms: Transform[]): string {
  if (listsAwsNodesOnly(input)) return renameArnRefs(input, transforms);
  let out = input;
  for (const { start, end } of awsNodeSubqueries(out).reverse()) {
    const pipe = out.indexOf('|', end);
    if (/(?<![\w.$`])arn(?![\w.`:])/.test(out.slice(end, pipe < 0 ? out.length : pipe))) continue;
    out = out.slice(0, start) + renameArnRefs(out.slice(start, end), transforms) + out.slice(end);
  }
  return out;
}
function renameArnRefs(input: string, transforms: Transform[]): string {
  const mask = codeMask(input);
  const refs = [...input.matchAll(/(?<![\w.$`])arn(?![\w.`:])/g)].filter((m) => mask[m.index!]);
  if (!refs.length) return input;
  if (refs.some((m) => /^\s*=(?!=)/.test(input.slice(m.index! + 3)))) return input;
  let out = input;
  for (const m of refs.reverse()) out = `${out.slice(0, m.index!)}aws.arn${out.slice(m.index! + 3)}`;
  transforms.push({ kind: 'entity-dim', before: 'arn', after: 'aws.arn', detail: 'the node’s ARN is the aws.arn field; arn reads null on new AWS nodes' });
  return out;
}

// ─── Pass 2.6b: <dt.smartscape.X>.entity.name → getNodeName(X) ─────────────
//
// After the dim swap a classic `<dim>.entity.name` field path survives as
// `dt.smartscape.X.entity.name`, which is not a field — the node name comes from
// getNodeName(). Reviewer-confirmed; dominant across the corpus (388 tiles). The
// negative lookahead skips an assignment LHS (`… .entity.name = …`), keeping
// comparisons (`==`) and reads.
const DIM_ENTITY_NAME_RE = /\b(dt\.smartscape\.[a-z0-9_]+)\.entity\.name\b(?!\s*=(?!=))/g;
function rewriteDimEntityName(input: string, transforms: Transform[]): string {
  return input.replace(DIM_ENTITY_NAME_RE, (full, dim: string) => {
    const repl = `getNodeName(${dim})`;
    transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: 'dt.smartscape.X.entity.name → getNodeName(X)' });
    return repl;
  });
}

// ─── Pass 2.56b: <dt.smartscape.X>.tags field-access → tags:aws record ────
//
// A classic `<dim>.tags` field access survives the dim swap as
// `dt.smartscape.X.tags`, but the AWS tag record is `tags:aws` (read via
// getNodeField). Convert to `getNodeField(dt.smartscape.X, "tags:aws")` — which
// then lets the tag-FILTER pass (2.57) rewrite any `in(…"[AWS]Key:"…)` around it.
const DIM_TAGS_RE = /\b(dt\.smartscape\.[a-z0-9_]+)\.tags\b(?!:)/g;
function rewriteDimTags(input: string, transforms: Transform[]): string {
  return input.replace(DIM_TAGS_RE, (full, dim: string) => {
    const repl = `getNodeField(${dim}, "tags:aws")`;
    transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: 'dt.smartscape.X.tags → getNodeField(X, "tags:aws")' });
    return repl;
  });
}

// ─── Pass 2.72: dangling dt.smartscape.aws_account column → account.name ──
//
// The classic `dt.entity.aws_credentials` used as a COLUMN (in a fields list, or
// getNodeName(...)) dim-swaps to `dt.smartscape.aws_account`, which is not a real
// column — there's no account dim on the series. When the credential collapse
// (Pass 0.5–0.7) ran it produced the account NAME under a prefixed lookup field
// (`account.name` via `prefix:"account."`), so point the dangling reference at
// that. Reviewer-confirmed (they hand-replaced it with the local account field);
// ~950 tiles on the corpus. No-op if we can't resolve the account-name column,
// or if `dt.smartscape.aws_account` is itself assigned (a self-defined column).
const ACCOUNT_LOOKUP_NAME_RE =
  /lookup\s*\[\s*smartscapeNodes\s+AWS_ACCOUNT\b[^\]]*\bname\b[^\]]*\][^|]*?prefix\s*:\s*"([^"]+)"/;
function rewriteLeftoverAccountColumn(input: string, transforms: Transform[]): string {
  if (!/\bdt\.smartscape\.aws_account\b/.test(input)) return input;
  // Skip if it's assigned somewhere (`dt.smartscape.aws_account = …`) — then it's
  // a (self-defined) column and its refs are valid; don't touch.
  if (/\bdt\.smartscape\.aws_account\s*=(?!=)/.test(input)) return input;
  // Resolve which column holds the account name: the native `aws.account.name`
  // dim (Pass 0.6 native path) wins; else the AWS_ACCOUNT lookup's prefixed
  // `<p>.name`; else a bare `account.name` — but NOT `aws.account.name` as a
  // substring (the `(?<!aws\.)` guard), which would emit a nonexistent field.
  const m = ACCOUNT_LOOKUP_NAME_RE.exec(input);
  const acctCol = /\baws\.account\.name\b/.test(input)
    ? 'aws.account.name'
    : m
      ? `${m[1]}name`
      : /(?<!aws\.)\baccount\.name\b/.test(input)
        ? 'account.name'
        : null;
  if (!acctCol) return input; // account-name column not resolvable → leave as-is
  let out = input;
  // getNodeName(dt.smartscape.aws_account) → the name column directly.
  out = out.replace(/getNodeName\(\s*dt\.smartscape\.aws_account\s*\)/g, () => {
    transforms.push({ kind: 'entity-dim', before: 'getNodeName(dt.smartscape.aws_account)', after: acctCol, detail: 'dangling credential/account ref → account-name lookup field' });
    return acctCol;
  });
  // Bare column reference (not an assignment LHS) → the account-name column.
  out = out.replace(/\bdt\.smartscape\.aws_account\b(?!\s*=(?!=))/g, () => {
    transforms.push({ kind: 'entity-dim', before: 'dt.smartscape.aws_account', after: acctCol, detail: 'dangling credential column → account-name lookup field (no account dim on the series)' });
    return acctCol;
  });
  return out;
}

// ─── Pass 2.57: classic AWS tag FILTER idiom → tag-record key compare ──────
//
// Classic filters test the serialized tag string for a "[AWS]<Key>:<value>"
// substring, e.g.  in(entityAttr(x,"tags"), "[AWS]ApplicationCI:fbs")  or
// in(concat("[AWS]env:", $Env), tags). After Pass 2.5 the tags source is the
// AWS tag RECORD (getNodeField(x,"tags:aws") or a var holding it), so the
// substring test is invalid ("field tags doesn't support …"). Rewrite to a
// direct record-key compare: <tags>[<Key>] == <value>. Scoped to AWS tag
// sources only (getNodeField(…,"tags:aws") or a var assigned from it) so span /
// non-AWS `tags` usage is never touched (reviewer caught an over-reach on spans).
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─── Pass 2.73: classic `contains(<tags>, "Key:value")` → tag-record key read ──
//
// Classic `entityAttr(x,"tags")` serialises to a list of "Key:value" strings, so
// dashboards and alerts filter it with a substring test. On the new side the AWS
// tag field is a RECORD whose toString() is JSON — `{"ApplicationCI":"bbt"}` —
// so the classic substring never appears and the filter silently matches zero.
//
// Measured on AWS_MSK_CLUSTER (nic55601):
//   classic  contains(tags, "ApplicationCI:bbt")               9 of 102
//   ours     contains(toString(tags), "ApplicationCI:bbt")     0 of 110  <- silent
//   fixed    contains(tags[ApplicationCI], "bbt")              9 of 110  <- parity
//
// `location` is not an AWS tag: it is the classic region auto-tag, and it is not
// universally present. Region is a FIELD on every AWS node, so read it there —
// the entity is the reliable source, the tag is not:
//   classic  contains(tags, "location:us-east-2")             47 of 102
//   ours     contains(toString(tags), "location:…")            0 of 110  <- silent
//   fixed    matchesValue(getNodeField(d,"aws.region"), "…")  51 of 110
//
// Scoped to values containing NO colon, which is what keeps ARNs out of here
// (`contains(tags, "arn:aws:kafka:…")` — 120 uses in the corpus, where `arn` is
// a value fragment rather than a tag key).
const CLASSIC_REGION_TAG = /^location$/i;
/**
 * The classic integration's own `ARN:arn\:aws\:…` tag (51,626 Prod devices, colons
 * escaped). No AWS tag uses the key; every new node has aws.arn (SQS 5,014 of 5,014).
 */
const CLASSIC_ARN_TAG = /^ARN$/;
/** `tags` passed bare to a string function — the shape Pass 2.75 fixes. */
const STRING_FN_NAMES = 'matchesPhrase|matchesValue|contains|startsWith|endsWith|lower|upper';

function rewriteClassicTagSubstringFilters(input: string, transforms: Transform[]): string {
  // Only vars bound to a STRINGIFIED AWS tag record carry the classic idiom.
  const assignRe =
    /\b([A-Za-z_]\w*)\s*=\s*toString\(\s*getNodeField\(\s*([^,()]+?)\s*,\s*"tags:aws"\s*\)\s*\)/g;
  const bound = new Map<string, string>();
  for (let m = assignRe.exec(input); m; m = assignRe.exec(input)) bound.set(m[1]!, m[2]!.trim());
  if (bound.size === 0) return input;

  let out = input;
  for (const [v, dim] of bound) {
    const filterRe = new RegExp(
      `contains\\(\\s*${escapeRegExp(v)}\\s*,\\s*"(?:\\[AWS\\])?([A-Za-z][\\w-]*):([^":]*)"\\s*\\)`,
      'g'
    );
    // Placeholder first: whether the var can hold a record depends on whether
    // any string-function use of it SURVIVES this rewrite.
    const marker = `\u0001TAGREC:${v}\u0001`;
    const pending: Array<{ before: string; key: string; value: string; region: boolean }> = [];
    out = out.replace(filterRe, (full, key: string, value: string) => {
      const region = CLASSIC_REGION_TAG.test(key);
      pending.push({ before: full, key, value, region });
      return region
        ? `matchesValue(getNodeField(${dim}, "aws.region"), ${JSON.stringify(value)})`
        : `contains(${marker}[${canonicalTagKey(key)}], ${JSON.stringify(value)})`;
    });
    if (pending.length === 0) continue;

    // If nothing else treats the var as a string, drop the toString() so it
    // holds the record and reads cleanly as `tags[Key]`. Otherwise leave the
    // var alone and index the record inline — unwrapping it would silently
    // break the remaining string use.
    const stillString = new RegExp(`\\b(?:${STRING_FN_NAMES})\\(\\s*${escapeRegExp(v)}\\s*[,)]`).test(out);
    if (stillString) {
      out = out.split(marker).join(`getNodeField(${dim}, "tags:aws")`);
    } else {
      out = out.split(marker).join(v);
      out = out.replace(
        new RegExp(`\\b${escapeRegExp(v)}\\s*=\\s*toString\\(\\s*(getNodeField\\(\\s*[^,()]+?\\s*,\\s*"tags:aws"\\s*\\))\\s*\\)`, 'g'),
        (_m, gnf: string) => `${v} = ${gnf}`
      );
    }

    for (const p of pending) {
      transforms.push({
        kind: 'entity-dim',
        before: p.before,
        after: p.region
          ? `matchesValue(getNodeField(${dim}, "aws.region"), ${JSON.stringify(p.value)})`
          : `contains(${stillString ? `getNodeField(${dim}, "tags:aws")` : v}[${canonicalTagKey(p.key)}], ${JSON.stringify(p.value)})`,
        detail: p.region
          ? 'classic `location` tag → aws.region field (region is a node field, not a universally present tag)'
          : `classic tag substring → tag-record key read (${p.key}); the serialized record is JSON, so "Key:value" never matches`,
      });
    }
  }
  return out;
}

// ─── Pass 2.73b: classic `expand tags` + splitString extraction → record read ─
//
// The other half of the array→record change. Where the classic query kept the
// tag ARRAY (no toString), it expanded one row per tag and picked values out
// with splitString:
//
//   | expand tags
//   | fieldsAdd AppCI  = if(contains(tags, "[AWS]ApplicationCI"), splitString(tags, "[AWS]ApplicationCI:")[1])
//   | fieldsAdd Region = if(contains(tags, "location:"),          splitString(tags, "location:")[1])
//
// `expand` of a record yields a single null row, so the whole block produces
// nothing. The record makes the scaffolding unnecessary: read the key directly
// and drop the expand.
//
// Deliberately a DIRECT translation, not a rewrite: the surrounding shape —
// including the `summarize … takeFirst(…)` that existed only to collapse the
// expanded rows — is left exactly as the author wrote it. Converting the
// constructs the data model forces and nothing else keeps the diff reviewable
// and keeps us out of the business of second-guessing query intent.
function rewriteClassicTagExpandIdiom(input: string, transforms: Transform[]): string {
  // The array idiom binds the tag field WITHOUT toString().
  const assignRe = /\b([A-Za-z_]\w*)\s*=\s*getNodeField\(\s*([^,()]+?)\s*,\s*"tags:aws"\s*\)/g;
  const bound = new Map<string, string>();
  for (let m = assignRe.exec(input); m; m = assignRe.exec(input)) bound.set(m[1]!, m[2]!.trim());
  if (bound.size === 0) return input;

  let out = input;
  for (const [v, dim] of bound) {
    const V = escapeRegExp(v);
    if (!new RegExp(`\\|\\s*expand\\s+${V}\\b`).test(out)) continue;

    const replaceKey = (key: string): string =>
      CLASSIC_REGION_TAG.test(key) ? `getNodeField(${dim}, "aws.region")` : `${v}[${canonicalTagKey(key)}]`;
    const note = (before: string, after: string, key: string) =>
      transforms.push({
        kind: 'entity-dim',
        before,
        after,
        detail: CLASSIC_REGION_TAG.test(key)
          ? 'classic `location` tag → aws.region field (region is a node field, not a universally present tag)'
          : `classic expand+splitString tag extraction → tag-record key read (${key})`,
      });

    // `if(contains(tags, "<K>"), splitString(tags, "<K>:")[1])` — the guarded form.
    out = out.replace(
      new RegExp(
        `if\\(\\s*contains\\(\\s*${V}\\s*,\\s*"[^"]*"\\s*\\)\\s*,\\s*splitString\\(\\s*${V}\\s*,\\s*"(?:\\[AWS\\])?([^":]+):"\\s*\\)\\s*\\[\\s*1\\s*\\]\\s*\\)`,
        'g'
      ),
      (full, key: string) => {
        const repl = replaceKey(key.trim());
        note(full, repl, key.trim());
        return repl;
      }
    );
    // Bare `splitString(tags, "<K>:")[1]` with no guard.
    out = out.replace(
      new RegExp(`splitString\\(\\s*${V}\\s*,\\s*"(?:\\[AWS\\])?([^":]+):"\\s*\\)\\s*\\[\\s*1\\s*\\]`, 'g'),
      (full, key: string) => {
        const repl = replaceKey(key.trim());
        note(full, repl, key.trim());
        return repl;
      }
    );
    // The key picked by a FILTER, the value split off on the bare colon:
    //   | filter matchesPhrase(tags, "[AWS]env:") | fieldsAdd env = splitString(tags, ":")[1]
    // After the expand, the filter keeps the one row holding that key, so it is
    // "the key is present"; the split is its value. Paired with the NEAREST
    // following split, never across another matchesPhrase on the var.
    // Measured (sfz80352, DynamoDB): classic prd 2,257 / dev 1 series; this
    // translation prd 2,331 (the new integration's series set differs slightly).
    out = out.replace(
      new RegExp(
        `filter\\s+matchesPhrase\\(\\s*${V}\\s*,\\s*"(?:\\[AWS\\])?([^":]+):"\\s*\\)` +
          `((?:(?!matchesPhrase\\(\\s*${V}\\b)[\\s\\S])*?)` +
          `splitString\\(\\s*${V}\\s*,\\s*":"\\s*\\)\\s*\\[\\s*1\\s*\\]`,
        'g'
      ),
      (full, key: string, between: string) => {
        const read = replaceKey(key.trim());
        const repl = `filter isNotNull(${read})${between}${read}`;
        note(full, repl, key.trim());
        return repl;
      }
    );
    // A phrase match on one whole "Key:value" tag → the same match on that key's
    // value: `matchesPhrase(tags, "[AWS]ApplicationCI:evd")` →
    // `matchesPhrase(tags[ApplicationCI], "evd")`. Keeps matchesPhrase's own
    // semantics (token match, case-insensitive) rather than swapping in ==.
    // Measured (sfz80352, Lambda appci evd): classic 2 series, this form 2.
    out = out.replace(
      new RegExp(`matchesPhrase\\(\\s*${V}\\s*,\\s*"(?:\\[AWS\\])?([A-Za-z][\\w-]*):([^":]+)"\\s*\\)`, 'g'),
      (full, key: string, value: string) => {
        const repl = `matchesPhrase(${replaceKey(key.trim())}, ${JSON.stringify(value)})`;
        note(full, repl, key.trim());
        return repl;
      }
    );
    // A lowercased substring test on one "key:value" tag →
    // `contains(lower(tags[Key]), "value")`. The key comes back to its canonical
    // casing (ApplicationCI — the standard the team set on 2026-10-01); lower()
    // stays on the VALUE, so the match is as case-free as the author wrote it.
    // BBT - SNS NumberOfNotificationsFailed: classic 4 series, this form 4, the
    // left-alone form 0 of 343. A reviewer wrote tags[ApplicationCI] == "bbt".
    out = out.replace(
      new RegExp(`contains\\(\\s*lower\\(\\s*${V}\\s*\\)\\s*,\\s*"(?:\\[aws\\])?([a-z][\\w-]*):([^":]+)"\\s*\\)`, 'gi'),
      (full, key: string, value: string) => {
        const repl = CLASSIC_REGION_TAG.test(key)
          ? `contains(lower(getNodeField(${dim}, "aws.region")), ${JSON.stringify(value.toLowerCase())})`
          : `contains(lower(${v}[${canonicalTagKey(key)}]), ${JSON.stringify(value.toLowerCase())})`;
        note(full, repl, key.trim());
        return repl;
      }
    );
    // A phrase match on a key alone ("[AWS]env:") with no paired split: the key is present.
    out = out.replace(
      new RegExp(`matchesPhrase\\(\\s*${V}\\s*,\\s*"(?:\\[AWS\\])?([A-Za-z][\\w-]*):"\\s*\\)`, 'g'),
      (full, key: string) => {
        const repl = `isNotNull(${replaceKey(key.trim())})`;
        note(full, repl, key.trim());
        return repl;
      }
    );

    // Drop the expand only once nothing treats the var as a tag STRING any
    // more. A survivor means we did not understand the query, and removing the
    // expand would change its meaning rather than preserve it.
    // The use may be WRAPPED — `contains(lower(tags), "applicationci:bbt")` is
    // still treating the var as a string, and dropping the expand there leaves
    // a filter that matches nothing. Found on BBT - SNS
    // NumberOfNotificationsFailed, where this guard let the expand go.
    // Live code only: an author's commented-out `//| filter matchesPhrase(tags, …)`
    // is not a use (found on an EVD Lambda tile — it kept the expand).
    const mask = codeMask(out);
    const code = Array.from(out, (ch, i) => (mask[i] ? ch : ' ')).join('');
    const stillStringy = new RegExp(
      `(?:contains|splitString|matchesPhrase|matchesValue|startsWith|endsWith)\\(\\s*` +
        `(?:(?:lower|upper|toString|arraySort)\\(\\s*)?${V}\\s*[,)]`
    ).test(code) || new RegExp(`(?:lower|upper|arraySort)\\(\\s*${V}\\s*\\)`).test(code);
    if (stillStringy) continue;
    const expandRe = new RegExp(`\\s*\\|\\s*expand\\s+${V}\\b[^\\n|]*`, 'g');
    if (expandRe.test(out)) {
      expandRe.lastIndex = 0;
      out = out.replace(expandRe, '');
      transforms.push({
        kind: 'entity-dim',
        before: `| expand ${v}`,
        after: '(removed)',
        detail: 'tags:aws is a record, not the classic array — expand yields one null row, and the key reads above no longer need it',
      });
    }
  }
  return out;
}

// ─── Pass 1.53: metric dimensions whose real name contains a space ─────────────
//
// The new MSK metric KEYS spell their dimensions with underscores —
// `cloud.aws.kafka.MessagesInPerSec.By.Broker_ID.Cluster_Name.Topic` — but the
// dimensions on the series are named with SPACES. Measured on nic55601:
//   by:{Broker_ID}               1 series, all null      by:{`Broker ID`}               6, none null
//   by:{Consumer_Group}          0 of 9,468 non-null     by:{`Consumer Group`}          9,468
//   by:{Cluster_Name}            0 of 9,468 non-null     by:{`Cluster Name`}            9,468
//   by:{Client_Authentication}   0 of 8 non-null         by:{`Client Authentication`}   8
// So the classic dimension name carried over 1:1 — which every classic query
// does — splits into one null group and filters on it match nothing. A
// reviewer fixed exactly this in alert batch-03 (2026-10-08).
//
// Direct translation, not a rename: in `by:{}` the dimension is ALIASED back to
// the classic name (`Broker_ID = \`Broker ID\``, the form a dashboard reviewer
// used and which runs), so every later reference in the pipeline still works.
// Inside the same timeseries command (its filters) the real name is used.
// Scoped to the services where it is measured.
const SPACED_DIMS: Record<string, Record<string, string>> = {
  kafka: {
    Broker_ID: 'Broker ID',
    Client_Authentication: 'Client Authentication',
    Cluster_Name: 'Cluster Name',
    Consumer_Group: 'Consumer Group',
  },
};

function rewriteSpacedMetricDims(input: string, transforms: Transform[]): string {
  let out = input;
  // Right to left, so earlier command offsets stay valid as we splice.
  for (const cmd of timeseriesCommands(out).reverse()) {
    const text = out.slice(cmd.start, cmd.end);
    const svc = /`?cloud\.aws\.([a-z0-9_]+)\.[A-Za-z0-9]+\.By\./.exec(text)?.[1];
    const dims = svc ? SPACED_DIMS[svc] : undefined;
    if (!dims) continue;
    const names = Object.keys(dims);
    const by = topLevelBy(out, cmd);
    const mask = codeMask(out);
    const changed: string[] = [];

    // Bare uses inside the command but outside the by-clause (filters, args).
    // A name is a dim reference only as a whole identifier: not part of the
    // metric key (preceded by `.`), not already backticked, not in a string.
    const idRe = new RegExp(`(?<![\\w.\`])(${names.map(escapeRegExp).join('|')})(?![\\w\`])`, 'g');
    const replaceIn = (from: number, to: number): string => {
      const seg = out.slice(from, to);
      return seg.replace(idRe, (m, name: string, off: number) => {
        if (!mask[from + off]) return m;
        changed.push(name);
        return `\`${dims[name]}\``;
      });
    };

    let rebuilt: string;
    if (by) {
      const body = out.slice(by.open + 1, by.close);
      // Split the by-body on top-level commas.
      const items: string[] = [];
      let depth = 0, last = 0;
      for (let i = 0; i < body.length; i++) {
        const ch = body[i]!;
        if (!mask[by.open + 1 + i]) continue;
        if (ch === '(' || ch === '{' || ch === '[') depth++;
        else if (ch === ')' || ch === '}' || ch === ']') depth--;
        else if (ch === ',' && depth === 0) { items.push(body.slice(last, i)); last = i + 1; }
      }
      items.push(body.slice(last));
      const newItems = items.map((item) => {
        const m = /^(\s*)(?:([A-Za-z_][\w.]*|`[^`]+`)\s*=\s*)?`?([A-Za-z_]\w*)`?(\s*)$/.exec(item);
        if (!m || !dims[m[3]!]) return item;
        changed.push(m[3]!);
        const alias = m[2] ?? m[3]!;
        return `${m[1]}${alias} = \`${dims[m[3]!]}\`${m[4]}`;
      });
      rebuilt = replaceIn(cmd.start, by.open + 1) + newItems.join(',') + replaceIn(by.close, cmd.end);
    } else {
      rebuilt = replaceIn(cmd.start, cmd.end);
    }
    if (!changed.length) continue;
    out = out.slice(0, cmd.start) + rebuilt + out.slice(cmd.end);
    transforms.push({
      kind: 'entity-dim',
      before: [...new Set(changed)].join(', '),
      after: [...new Set(changed)].map((n) => `\`${dims[n]}\``).join(', '),
      detail: `the new ${svc} metrics name these dimensions with spaces; the underscore names are null on every series (aliased back in by:{} so later references still work)`,
    });
  }
  return out;
}

// ─── Pass 2.73c: classic tag `parse` idiom → record key reads ──────────────────
//
// The most common classic way to pull tag values out of the ARRAY: sort it,
// stringify it, and pattern-match "Key:" prefixes —
//
//   | fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")
//   | parse toString(arraySort(tags)), "LD 'ApplicationCI:'ALPHA:appci LD 'env:'ALPHA:env"
//
// On the record this parses JSON and matches nothing. Each `LD 'Key:'TYPE:name`
// item is simply "the value of Key, as name", so it becomes
//
//   | fieldsAdd appci = tags[ApplicationCI], env = tags[env]
//
// 444 queries in the 364 used-but-untracked dashboards use exactly this pattern
// (2026-10-07). Measured on sfz80352 (ECS CPU by service): the top appci/env
// groups match series-for-series (cuw/prd 278, dqn/prd 277, cwo/prd 191, …);
// totals 3,910 classic vs 4,012 here, the new integration's series set.
//
// Two deliberate differences, both in the direction of returning data: classic
// ALPHA stops at the first non-letter, the key read gives the whole value; and a
// classic parse is all-or-nothing, the key reads are independent. Anything but a
// plain sequence of those items is left alone — the lint keeps it blocked.
//
// Variants handled (all seen in the tracked backlog, 2026-10-07):
//   - `parse lower(toString(arraySort(tags))), "LD 'applicationci:'ALPHA:x …"` —
//     251 queries. Lowercased keys go back through the canonical casing table and
//     the read is wrapped in lower() so values stay lowercase. Measured on
//     sfz80352 (EC2 CPU): 32 of 33 classic applicationci/env groups present with
//     at least the classic series count; the one missing is null/null, the
//     all-or-nothing artefact above.
//   - `DATA` instead of `LD`; a character class as the value type
//     (`[a-zA-Z0-9-]*:location`).
//   - keys containing colons (`aws:cloudformation:stack-name:`), read with a
//     backtick-quoted key — verified to work against the record.
const TAG_PARSE_ITEM =
  /^\s*(?:LD|DATA)\s*'(?:\[AWS\])?([^']+):'\s*(?:ALPHA|ALNUM|WORD|NSPACE|\[[^\]]*\][*+]?)\s*:\s*([A-Za-z_]\w*)/i;
function tagParseItems(pattern: string): Array<{ key: string; name: string }> | null {
  const items: Array<{ key: string; name: string }> = [];
  let rest = pattern;
  while (rest.trim()) {
    const m = TAG_PARSE_ITEM.exec(rest);
    if (!m) return null;
    items.push({ key: m[1]!.trim(), name: m[2]! });
    rest = rest.slice(m[0].length);
  }
  return items.length ? items : null;
}
/** A record key as DQL accepts it: bare when it is an identifier, backtick-quoted otherwise. */
const tagKeyRef = (key: string): string => {
  const k = canonicalTagKey(key);
  return /^[A-Za-z_]\w*$/.test(k) ? k : `\`${k}\``;
};

/**
 * Stands for "the node's own field" where the tag passes keep a var → node-dim
 * map: in a query that lists AWS nodes, a bare `tags` is the node's record.
 */
const OWN_NODE = '';
const nodeFieldRead = (dim: string, field: string): string => (dim === OWN_NODE ? field : `getNodeField(${dim}, "${field}")`);
const regionRead = (dim: string): string => nodeFieldRead(dim, 'aws.region');

/**
 * True when the query lists AWS nodes and nothing else, so a bare `tags` (or
 * `customProperties`) is that node's own field. Dashboards write these lists
 * as `fetch dt.entity.aws_*` (restructured by Pass 1.6) or, hand-migrated, as
 * `smartscapeNodes AWS_*`. Subqueries are out: there the field may belong to
 * another source.
 */
function listsAwsNodesOnly(q: string): boolean {
  const mask = codeMask(q);
  const code = Array.from(q, (ch, i) => (mask[i] ? ch : ' ')).join('');
  return /^\s*smartscapeNodes\s+"?AWS_/.test(q.replace(/^(?:\s*\/\/[^\n]*(?:\n|$))*/, '')) &&
    !/\b(?:lookup|join|joinNested|append)\s*\[/.test(code);
}

/**
 * `| lookup [smartscapeNodes AWS_X | fields name, id, tags], …, fields: {name, tags}`
 * brings the AWS node's tag RECORD in as `tags` (nic55601: tags[ApplicationCI]
 * readable on 136 of 136 MSK clusters).
 */
function lookupBringsNodeTags(q: string): boolean {
  return /\blookup\s*\[\s*smartscapeNodes\s+"?AWS_[A-Z0-9_]+"?[^\]]*\|\s*fields\b[^\]|]*\btags\b[^\]]*\][^|]*\bfields\s*:\s*\{[^}]*\btags\b/.test(q);
}
/** Stands for "the tags a lookup brought in": there is no node to read aws.region from. */
const LOOKUP_NODE = '\0lookup';

function rewriteClassicTagParseIdiom(input: string, transforms: Transform[]): string {
  // Like the expand idiom, this binds the tag field WITHOUT toString().
  const assignRe = /\b([A-Za-z_]\w*)\s*=\s*getNodeField\(\s*([^,()]+?)\s*,\s*"tags:aws"\s*\)/g;
  const bound = new Map<string, string>();
  for (let m = assignRe.exec(input); m; m = assignRe.exec(input)) bound.set(m[1]!, m[2]!.trim());
  // EIF - AWS Lambda and CMT AWS Lambda & Logs parse the Lambda node's own tags.
  if (!bound.has('tags') && listsAwsNodesOnly(input)) bound.set('tags', OWN_NODE);
  // EVD Lambda Errors (alert batch-15) parses the tags a lookup brought in. The
  // reviewer's fix returned the same 3 functions as classic; this form left env
  // null and returned none.
  if (!bound.has('tags') && lookupBringsNodeTags(input)) bound.set('tags', LOOKUP_NODE);

  // Inside `lookup [smartscapeNodes AWS_X | …]` a bare `tags` is that node's own
  // record (the Prod region-failover dashboards read applicationci there). Those
  // bodies go first, so a region read there takes the node's own aws.region.
  let out = input;
  for (const { start, end } of awsNodeSubqueries(out).reverse()) {
    out = out.slice(0, start) + rewriteTagReads(out.slice(start, end), 'tags', OWN_NODE, transforms) + out.slice(end);
  }
  for (const [v, dim] of bound) out = rewriteTagReads(out, v, dim, transforms);
  return out;
}

/** Body spans of `lookup [smartscapeNodes AWS_X …]` subqueries (string literals skipped). */
function awsNodeSubqueries(q: string): Array<{ start: number; end: number }> {
  const mask = codeMask(q);
  const out: Array<{ start: number; end: number }> = [];
  for (const m of q.matchAll(/\blookup\s*\[(?=\s*smartscapeNodes\s+"?AWS_)/g)) {
    if (!mask[m.index!]) continue;
    const start = m.index! + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < q.length && depth > 0; i++) {
      if (!mask[i]) continue;
      if (q[i] === '[') depth++;
      else if (q[i] === ']') depth--;
    }
    if (depth === 0) out.push({ start, end: i - 1 });
  }
  return out;
}

/** Passes 2.73c and 2.73e for one tag source: `v` holds the tag record of node `dim`. */
function rewriteTagReads(input: string, v: string, dim: string, transforms: Transform[]): string {
  let out = input;
  {
    const V = escapeRegExp(v);
    const inner = `toString\\(\\s*(?:arraySort\\(\\s*${V}\\s*\\)|${V})\\s*\\)`;
    // The pattern may hold escaped quotes (`[^,^\"]*`, DHW SQS on Prod).
    const parseRe = new RegExp(`\\|\\s*parse\\s+(?:(lower)\\(\\s*${inner}\\s*\\)|${inner})\\s*,\\s*"((?:[^"\\\\]|\\\\.)*)"`, 'g');
    // Pass 2.73's substring idiom with the toString() written inline rather than
    // on the variable: `contains(toString(tags), "ApplicationCI:arl")`.
    out = out.replace(
      new RegExp(`contains\\(\\s*toString\\(\\s*${V}\\s*\\)\\s*,\\s*"(?:\\[AWS\\])?([A-Za-z][\\w-]*):([^":]*)"\\s*\\)`, 'g'),
      (full, key: string, value: string) => {
        if (CLASSIC_REGION_TAG.test(key) && dim === LOOKUP_NODE) return full;
        const repl = CLASSIC_REGION_TAG.test(key)
          ? `matchesValue(${regionRead(dim)}, ${JSON.stringify(value)})`
          : `contains(${v}[${tagKeyRef(key)}], ${JSON.stringify(value)})`;
        transforms.push({
          kind: 'entity-dim',
          before: full,
          after: repl,
          detail: `classic tag substring → tag-record key read (${key}); the serialized record is JSON, so "Key:value" never matches`,
        });
        return repl;
      }
    );
    out = out.replace(parseRe, (full, lowered: string | undefined, pattern: string) => {
      const items = tagParseItems(pattern);
      if (!items) return full;
      if (dim === LOOKUP_NODE && items.some(({ key }) => CLASSIC_REGION_TAG.test(key) || CLASSIC_ARN_TAG.test(key))) return full;
      const reads = items.map(({ key, name }) => {
        const read = CLASSIC_REGION_TAG.test(key)
          ? regionRead(dim)
          : CLASSIC_ARN_TAG.test(key)
            ? nodeFieldRead(dim, 'aws.arn')
            : `${v}[${tagKeyRef(key)}]`;
        return `${name} = ${lowered ? `lower(${read})` : read}`;
      });
      const repl = `| fieldsAdd ${reads.join(', ')}`;
      transforms.push({
        kind: 'entity-dim',
        before: full.trim(),
        after: repl,
        detail: `classic tag parse (${items.map((i) => i.key).join(', ')}) → tag-record key reads; tags:aws is a record, so the "Key:" pattern never matches it`,
      });
      return repl;
    });
    out = out.replace(firstTagValueRe(V), (full, p1?: string, s1?: string, p2?: string, s2?: string) => {
      const [pattern, src] = p1 !== undefined ? [p1, s1!] : [p2!, s2!];
      const key = tagKeyInPattern(pattern);
      if (!key) return full;
      const region = CLASSIC_REGION_TAG.test(key);
      if (region && dim === LOOKUP_NODE) return full;
      const read = region ? regionRead(dim) : `${v}[${tagKeyRef(key)}]`;
      const repl = src.startsWith('lower') ? `lower(${read})` : read;
      transforms.push({
        kind: 'entity-dim',
        before: full,
        after: repl,
        detail: `classic first-matching-tag value (${key}) → tag-record key read; tags:aws is a record, so ${v}[] never yields "Key:value" strings`,
      });
      return repl;
    });
  }
  return out;
}

// ─── Pass 2.73e: the first matching tag's value via iCollectArray → key read ──
//
// The other classic way to pull one tag's value out of the ARRAY, copied into
// 143 queries across both tenants' dashboards, notebooks and alerts:
//
//   | fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")
//   | fieldsAdd applicationci = splitString(arrayRemoveNulls(iCollectArray(
//       if(matchesValue(tags[], "*[AWS]ApplicationCI*"), lower(tags[]))))[0], ":")[1]
//
// On the record `tags[]` yields no "Key:value" strings, so the field is null on
// every row. It becomes `lower(tags[ApplicationCI])`; `"*location*"` becomes the
// node's aws.region. Kong Gateway : ECS Memory Utilization (alert batch-18):
// the reviewer's key reads populated 270 of 270 series, the classic form 0.
//
// Only when the literal names a KEY, by the rule of Pass 2.73d. As in 2.73c,
// classic splitString()[1] stopped at a second colon; the key read gives the
// whole value.
function firstTagValueRe(V: string): RegExp {
  const cond =
    String.raw`if\(\s*(?:matchesValue|matchesPhrase)\(\s*${V}\[\]\s*,\s*"([^"]*)"\s*\)\s*,\s*` +
    String.raw`(lower\(\s*${V}\[\]\s*\)|${V}\[\])\s*(?:,\s*else\s*:\s*null\s*)?\)`;
  // `iCollectArray(if(…))`, or with the condition in its own parentheses
  // (groups 1-2 or 3-4).
  return new RegExp(
    String.raw`splitString\(\s*arrayRemoveNulls\(\s*iCollectArray\(\s*(?:${cond}|\(\s*${cond}\s*\))\s*\)\s*\)\s*\[\s*0\s*\]\s*,\s*":"\s*\)\s*\[\s*1\s*\]`,
    'g'
  );
}
/**
 * The tag key a classic wildcard literal names (`*[AWS]Env*`, `*applicationci*`,
 * `ApplicationCI:`, `*[AWS]kuma.io/mesh*`), or null.
 */
function tagKeyInPattern(pattern: string): string | null {
  const km = /^(\[AWS\])?([A-Za-z][\w./-]*)(:?)$/i.exec(pattern.replace(/^\*+|\*+$/g, ''));
  if (!km) return null;
  const key = km[2]!;
  return km[1] || km[3] || CANONICAL_TAG_KEYS[key.toLowerCase()] || CLASSIC_REGION_TAG.test(key) ? key : null;
}

// ─── Pass 2.73d: aliased `expand x = tags` + contains(x, "Key") → key read ────
//
// The ApplicationCI dropdown copied into 24 dashboards across both tenants
// expands the tag ARRAY under an alias, keeps the "[AWS]Key:value" entries whose
// text contains the key, and splits the value off:
//
//   fetch dt.entity.aws_application_load_balancer
//   | expand appci = tags | filter contains(appci, "ApplicationCI")
//   | expand env = tags   | filter contains(env, "env")
//   | fields appci | fieldsAdd applicationci = (splitString(appci,":"))[1]
//
// On the record the expand yields one null row, so the dropdown is empty
// (published EA Infra Dashboard: 0 values, classic 445). Each alias becomes that
// key's value, and its filter "the key is present":
//
//   | fieldsAdd appci = tags[ApplicationCI] | filter isNotNull(appci)
//   | fieldsAdd env = tags[env]             | filter isNotNull(env)
//   | fields appci | fieldsAdd applicationci = appci
//
// Measured on nic55601 with the ALB scope from Pass 1.6: 441 of the 445 classic
// values and none extra; the 4 are load balancers missing on the new connection.
// Classic contains() was a substring test on "Key:value", so `"env"` also matched
// a value containing "env"; reading the key is the intent the dropdowns show.
//
// Only when the literal names a KEY (written "[AWS]Key" or "Key:", or a measured
// key in CANONICAL_TAG_KEYS). `contains(appci, "ebi")` searched every tag's text
// (it returned Name and stack values too), which a key read cannot reproduce, so
// that query is left alone and the lint keeps it blocked. Likewise any other use
// of the alias.
function rewriteAliasedTagExpand(input: string, transforms: Transform[]): string {
  if (!listsAwsNodesOnly(input)) return input;
  const aliasRe = /\|\s*expand\s+([A-Za-z_]\w*)\s*=\s*tags\b(?!\s*\[)/g;
  const aliases = [...input.matchAll(aliasRe)].map((m) => m[1]!).filter((a) => a !== 'tags');
  if (!aliases.length) return input;

  let out = input;
  const notes: Transform[] = [];
  for (const a of new Set(aliases)) {
    const A = escapeRegExp(a);
    const expandRe = new RegExp(`(\\|\\s*)expand\\s+${A}\\s*=\\s*tags\\b`, 'g');
    const filterRe = new RegExp(`(\\|\\s*)filter\\s+contains\\(\\s*${A}\\s*,\\s*"([^"]*)"\\s*\\)(?=\\s*(?:\\||$))`, 'g');
    const splitRe = new RegExp(`\\(\\s*splitString\\(\\s*${A}\\s*,\\s*":"\\s*\\)\\s*\\)\\s*\\[\\s*1\\s*\\]|splitString\\(\\s*${A}\\s*,\\s*":"\\s*\\)\\s*\\[\\s*1\\s*\\]`, 'g');
    if ([...out.matchAll(expandRe)].length !== 1) return input;
    const filters = [...out.matchAll(filterRe)];
    if (filters.length !== 1) return input;
    const lit = filters[0]![2]!;
    const km = /^(\[AWS\])?([A-Za-z][\w-]*)(:?)$/.exec(lit);
    if (!km || !(km[1] || km[3] || CANONICAL_TAG_KEYS[km[2]!.toLowerCase()])) return input;
    const key = tagKeyRef(km[2]!);

    const next = out
      .replace(expandRe, (_m, pipe: string) => `${pipe}fieldsAdd ${a} = tags[${key}]`)
      .replace(filterRe, (_m, pipe: string) => `${pipe}filter isNotNull(${a})`)
      .replace(splitRe, a);
    // Whatever is left must be a plain column reference in a field list (or the
    // two lines just written). Anything else treated the alias as tag TEXT.
    const mask = codeMask(next);
    // Not inside `tags[…]`: the env alias reads the key of the same name.
    const useRe = new RegExp(`(?<![\\w.$\`[])${A}(?![\\w\`\\]])`, 'g');
    for (const m of next.matchAll(useRe)) {
      if (!mask[m.index!]) continue;
      const lineStart = next.lastIndexOf('|', m.index!) + 1;
      const head = next.slice(lineStart, m.index!);
      const tail = next.slice(m.index! + a.length, m.index! + a.length + 1);
      const ok =
        new RegExp(`^\\s*fieldsAdd\\s+$`).test(head) && /^\s/.test(tail) ? true // `fieldsAdd a = tags[K]`
        : new RegExp(`^\\s*filter\\s+isNotNull\\($`).test(head) ? true
        : /^\s*(?:fields|fieldsKeep|dedup|sort)\s+(?:[\w.`]+\s*,\s*)*$/.test(head) && /^(?:\s|,|$)/.test(tail) ? true // listed column
        : /=\s*$/.test(head) && /^\s*fieldsAdd\b/.test(head) && /^(?:\s|,|$)/.test(tail); // `fieldsAdd x = a`
      if (!ok) return input;
    }
    notes.push({
      kind: 'entity-dim',
      before: `expand ${a} = tags | filter contains(${a}, ${JSON.stringify(lit)})`,
      after: `fieldsAdd ${a} = tags[${key}] | filter isNotNull(${a})`,
      detail: `classic tag array expanded under an alias → the ${km[2]} key read; tags:aws is a record, so the expand yields one null row`,
    });
    out = next;
  }
  transforms.push(...notes);
  return out;
}

function rewriteAwsTagFilters(input: string, transforms: Transform[]): string {
  // Vars assigned an AWS tag record become additional safe tag sources.
  const tagVars = new Set<string>();
  const assignRe = /\b([A-Za-z_]\w*)\s*=\s*getNodeField\([^()]*,\s*"tags:aws"\)/g;
  for (let m = assignRe.exec(input); m; m = assignRe.exec(input)) tagVars.add(m[1]!);
  // A lookup's node tags too: 35 of 999 lower alerts filter them with the classic
  // "[AWS]Key:value" match afterwards (EPI QA, alert batches 05 and 07).
  if (lookupBringsNodeTags(input)) tagVars.add('tags');

  const gnf = 'getNodeField\\([^()]*,\\s*"tags:aws"\\)';
  const varAlt = [...tagVars].map(escapeRegExp).join('|');
  const tags = varAlt ? `(?:${gnf}|${varAlt})` : gnf;
  const K = '([^:"\\]]+)'; // tag key (no [AWS] prefix, no colon)

  let out = input;
  const eq = (full: string, te: string, key: string, value: string): string => {
    const repl = `${te.trim()}[${canonicalTagKey(key)}] == ${value.trim()}`;
    transforms.push({
      kind: 'entity-dim',
      before: full,
      after: repl,
      detail: `AWS tag filter → tag-record key compare (${key.trim()}); verify placement if inside a timeseries filter:{} block`,
    });
    return repl;
  };

  // in(<tags>, "[AWS]Key:literal")  /  reversed
  out = out.replace(new RegExp(`\\bin\\(\\s*(${tags})\\s*,\\s*"\\[AWS\\]${K}:([^"]*)"\\s*\\)`, 'g'),
    (full, te, key, val) => eq(full, te, key, `"${val}"`));
  out = out.replace(new RegExp(`\\bin\\(\\s*"\\[AWS\\]${K}:([^"]*)"\\s*,\\s*(${tags})\\s*\\)`, 'g'),
    (full, key, val, te) => eq(full, te, key, `"${val}"`));
  // in(<tags>, concat("[AWS]Key:", <expr>))  /  reversed
  out = out.replace(new RegExp(`\\bin\\(\\s*(${tags})\\s*,\\s*concat\\(\\s*"\\[AWS\\]${K}:"\\s*,\\s*([^()]+?)\\)\\s*\\)`, 'g'),
    (full, te, key, expr) => eq(full, te, key, expr));
  out = out.replace(new RegExp(`\\bin\\(\\s*concat\\(\\s*"\\[AWS\\]${K}:"\\s*,\\s*([^()]+?)\\)\\s*,\\s*(${tags})\\s*\\)`, 'g'),
    (full, key, expr, te) => eq(full, te, key, expr));
  // matchesValue(<tags>, "[AWS]Key:value") — the same match on that key's value,
  // keeping matchesValue's own semantics (case-insensitive, wildcards). Found in
  // alert batch-03 (EDK : Lambda High Errors), where a reviewer replaced it.
  // Also the wildcard forms `"*[AWS]ApplicationCI:elt*"` (CBS and ELT API Gateway
  // alerts, batch-36 prepare: tagged series exist, the record match found none)
  // and `"*env:stg*"` (ETD ECS and Redis Insights, 25 tiles). Without `[AWS]`
  // to anchor it a leading `*` could extend the key, so only a measured key.
  // The brackets and colon may be backslash-escaped (`"*\[AWS\]ApplicationCI\:cbs*"`,
  // 4 CBS SQS tiles). A `caseSensitive:` argument is kept (CPN EC2 CPU and RDS
  // DiskQueueDepth on Prod, 2026-12-18).
  out = out.replace(new RegExp(`\\bmatchesValue\\(\\s*(${tags})\\s*,\\s*"(\\*?)(\\\\?\\[AWS\\\\?\\])?([A-Za-z][\\w-]*)\\\\?:([^":\\\\]+)"(\\s*,\\s*caseSensitive\\s*:\\s*(?:true|false))?\\s*\\)`, 'g'),
    (full, te: string, star: string, aws: string | undefined, key: string, val: string, cs: string | undefined) => {
      if (star && !aws && !CANONICAL_TAG_KEYS[key.toLowerCase()] && !CLASSIC_REGION_TAG.test(key)) return full;
      const dim = /getNodeField\(\s*([^,()]+?)\s*,/.exec(te)?.[1];
      // `location` is the region auto-tag; read the field — but only when we know the node.
      if (CLASSIC_REGION_TAG.test(key) && !dim) return full;
      const repl = CLASSIC_REGION_TAG.test(key)
        ? `matchesValue(getNodeField(${dim}, "aws.region"), ${JSON.stringify(val)}${cs ?? ''})`
        : `matchesValue(${te.trim()}[${canonicalTagKey(key)}], ${JSON.stringify(val)}${cs ?? ''})`;
      transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: `classic tag matchesValue → the same match on the tag-record key (${key})` });
      return repl;
    });
  // A keyless wildcard (`"*arl*"`) searched every classic "Key:value" string. The
  // record's JSON text holds every key and value, so the same search runs on
  // toString() of it. 18 ARL OpenSearch alerts and DRE ECS on Prod; measured on
  // ARL Average Cluster Node CPU (24h): classic 2 series, the bare record 0, this 2.
  out = out.replace(new RegExp(`\\bmatchesValue\\(\\s*(${tags})\\s*,\\s*("\\*[^":*\\\\]+\\*")`, 'g'),
    (full, te: string, lit: string) => {
      const repl = `matchesValue(toString(${te.trim()}), ${lit}`;
      transforms.push({ kind: 'entity-dim', before: full, after: repl, detail: 'keyless tag wildcard → the same search on the tag record’s text (every key and value)' });
      return repl;
    });
  return out;
}

// ─── Late cleanup: drop duplicate columns in a fields / fieldsKeep clause ──
//
// When two distinct classic entities (e.g. custom_device AND a concrete type)
// collapse to the SAME Smartscape node type, a `fields …, A, …, A` list ends up
// with the identical column twice → the renderer errors. Dedupe exact-duplicate
// bare column tokens within each fields/fieldsKeep clause, keeping first order.
function dedupeFieldsClauses(input: string, transforms: Transform[]): string {
  return input.replace(/(\|\s*fields(?:Keep)?\s+)([^|]+)/g, (full, head: string, body: string) => {
    const parts = splitTopLevel(body).map((p) => p.trim());
    const seen = new Set<string>();
    const kept: string[] = [];
    let dropped = 0;
    for (const p of parts) {
      // Only dedupe simple column refs (no assignment / call), keep everything else.
      const isSimple = p.length > 0 && !/[=(]/.test(p);
      const dupKey = unquotedName(p);
      if (isSimple && seen.has(dupKey)) {
        dropped++;
        continue;
      }
      if (isSimple) seen.add(dupKey);
      kept.push(p);
    }
    if (dropped === 0) return full;
    transforms.push({
      kind: 'entity-dim',
      before: `fields …${dropped} duplicate column(s)`,
      after: 'deduped',
      detail: 'removed duplicate column(s) from a fields clause (two classic entities collapsed to one node type)',
    });
    return `${head}${kept.join(', ')}`;
  });
}

/**
 * Split on top-level commas only — commas nested inside ()/[]/{} OR inside a
 * string/backtick literal belong to a call or literal, not the column list.
 * A naive split shears function arguments apart: a repeated argument (two
 * tiles' `if(cond, "same")`) then looks like a duplicate column and gets
 * dropped, truncating the call. Reviewers hit exactly this — an if() losing
 * its "result if true" portion (EZE EKS Overview).
 */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && s[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// A classic bare field ref used as a `fieldsAdd` operand — `dt.entity.X.tags`,
// `dt.entity.X.entity.name` — auto-names its column. Our entity passes rewrite it
// to a function call (getNodeField/getNodeName), which as a bare fieldsAdd operand
// is invalid (FIELD_DOES_NOT_EXIST / needs a name). Reconstruct the classic
// auto-name so the column (and any viz ref to it) still resolves.
function autoNameFor(operand: string): string | null {
  let m = /^getNodeName\(\s*(.+?)\s*\)$/.exec(operand);
  if (m) return `${m[1]}.name`;
  m = /^getNodeField\(\s*(.+?)\s*,\s*"([^"]+)"\s*\)$/.exec(operand);
  if (m) return `${m[1]}.${m[2]!.split(':')[0]}`; // "tags:aws" → tags
  return null;
}
function nameBareEntityOperands(input: string, transforms: Transform[]): string {
  // Live code only. A comment right after the operand (a `//| filter …` line, or
  // the `/*CLASSIC ALERT CONFIG …*/` block on 143 ported Prod alerts) ended the
  // operand at a `|` inside the comment, so it went unnamed and a later
  // `.name` filter failed (ESW AuroraReplicaLag, Prod batch-30, 2026-12-18).
  // Commented-out code is left as written; the name goes into the original text.
  const comment = commentMask(input);
  const live = input.split('').map((ch, i) => (comment[i] && ch !== '\n' ? ' ' : ch)).join('');
  const inserts: Array<{ at: number; text: string }> = [];
  for (const m of live.matchAll(/(\|\s*fieldsAdd\s+)([^|]+)/g)) {
    const seen = new Set<string>();
    let at = m.index! + m[1]!.length;
    for (const p of splitTopLevel(m[2]!)) {
      const t = p.trim();
      const nm = /^[^=]+=(?!=)/.test(t) ? null : autoNameFor(t); // skip `name = …`
      if (nm) {
        let name = nm;
        let i = 2;
        while (seen.has(name)) name = `${nm}_${i++}`;
        seen.add(name);
        inserts.push({ at: at + /^\s*/.exec(p)![0].length, text: `\`${name}\` = ` });
      }
      at += p.length + 1;
    }
  }
  if (!inserts.length) return input;
  let out = input;
  for (const { at, text } of inserts.reverse()) out = out.slice(0, at) + text + out.slice(at);
  transforms.push({ kind: 'entity-dim', before: 'fieldsAdd <bare entity fn>', after: 'named', detail: 'named a bare getNodeName/getNodeField fieldsAdd operand (classic auto-named the column)' });
  return out;
}

// Filtering a smartscape ID dim against string values needs an explicit cast:
// `in(dt.smartscape.X, <values>)` → `in(toString(dt.smartscape.X), <values>)`.
// The dim is an ID type, so comparing it to string literals / a variable list
// silently returns nothing without toString. (Reviewer-confirmed on SQS +
// custom_device_ids variables.) Skips the classicEntitySelector value form
// (flagged for manual migration) and never touches `by:{…}` grouping.
const SMARTSCAPE_IN_FILTER_RE = /\bin\(\s*(dt\.smartscape\.[a-z0-9_]+)\s*,/g;
function rewriteSmartscapeIdFilter(input: string, transforms: Transform[]): string {
  return input.replace(SMARTSCAPE_IN_FILTER_RE, (full, dim: string, offset: number) => {
    const rest = input.slice(offset + full.length).trimStart();
    if (rest.startsWith('classicEntitySelector')) return full; // manual-migration path
    transforms.push({
      kind: 'entity-dim',
      before: full,
      after: `in(toString(${dim}),`,
      detail: 'filter on a smartscape ID dim → toString() cast (compares against string values)',
    });
    return `in(toString(${dim}),`;
  });
}

// Same collapse can duplicate a grouping dim inside a `by:{…}` clause (timeseries
// or summarize), which DQL rejects (FIELD_SPECIFIED_TWICE). Dedupe exact-duplicate
// simple dims per by-clause. Skips assignment/expr items (`X = …`, calls).
/**
 * A column name as DQL resolves it: `` `dt.smartscape.aws_msk_cluster` `` and the bare
 * form are the same column. Only a dotted identifier is unquoted; `` `Cluster Name` `` stays.
 * The CBS MSK alerts (Prod batches 06 and 08) split by both forms, which DQL refuses:
 * "would be created twice in the same command".
 */
function unquotedName(p: string): string {
  return /^`[A-Za-z_][\w.]*`$/.test(p) ? p.slice(1, -1) : p;
}

function dedupeByClauses(input: string, transforms: Transform[]): string {
  return input.replace(/\bby\s*:\s*\{([^}]*)\}/g, (full, body: string) => {
    const parts = splitTopLevel(body).map((p) => p.trim()).filter((p) => p.length > 0);
    const seen = new Set<string>();
    const kept: string[] = [];
    let dropped = 0;
    for (const p of parts) {
      const isSimple = !/[=(]/.test(p);
      if (isSimple && seen.has(unquotedName(p))) {
        dropped++;
        continue;
      }
      if (isSimple) seen.add(unquotedName(p));
      kept.push(p);
    }
    if (dropped === 0) return full;
    transforms.push({
      kind: 'entity-dim',
      before: 'by:{ …duplicate dim }',
      after: 'deduped',
      detail: 'removed duplicate grouping dim from a by-clause (two classic entities collapsed to one node type)',
    });
    return `by:{${kept.join(', ')}}`;
  });
}

/**
 * parseSelector, but never throws. Malformed selectors exist in real dashboards
 * and a parse failure must degrade to "leave it classic", not abort the rewrite.
 */
function safeParseSelector(selectorStr: string): ReturnType<typeof parseSelector> | null {
  try {
    return parseSelector(unescapeDqlString(selectorStr));
  } catch {
    return null;
  }
}

// ─── Late cleanup: drop the classic custom-device GROUP from AWS queries ──
//
// `dt.entity.custom_device_group` is purely an organizational container for the
// OLD AWS custom devices — a folder, not a resource. It has no Smartscape
// counterpart and no meaning in the new model, where scoping comes from the
// resource's own tags/dimensions (and, for these queries, from the management
// zone we already rewrote into an `aws.tags.*` filter). Left in place it is a
// permanently-null column that also adds a meaningless extra alert grain, since
// each series in a detector's by-clause is its own alert.
//
// Scoped to AWS metric queries so non-AWS panels that legitimately group by a
// custom-device group are untouched.
const CDG = 'dt\.entity\.custom_device_group';
const CDG_RE = new RegExp('`?' + CDG + '`?');

function dropCustomDeviceGroup(input: string, transforms: Transform[]): string {
  if (!/cloud\.aws\./.test(input) || !CDG_RE.test(input)) return input;
  let out = input;
  let removed = 0;

  // 1. Remove it as a grouping dim: by:{ …, dt.entity.custom_device_group, … }
  out = out.replace(/\bby\s*:\s*\{([^}]*)\}/g, (full, body: string) => {
    const kept = splitTopLevel(body).filter((p) => !CDG_RE.test(p.trim()) || /[=(]/.test(p));
    if (kept.length === splitTopLevel(body).length) return full;
    removed++;
    // An empty by-clause is invalid; drop the whole clause in that case.
    return kept.length ? `by:{${kept.map((p) => p.trim()).join(', ')}}` : '';
  });

  // 2. Drop a `| fieldsAdd …` whose ENTIRE body is about the group (the common
  //    `fieldsAdd entityName(dt.entity.custom_device_group)` label column).
  //    A clause that merely mentions it alongside other work is left alone.
  out = out.replace(/\|\s*fieldsAdd\s+([^|]+)/g, (full, body: string) => {
    const parts = splitTopLevel(body);
    const kept = parts.filter((p) => !CDG_RE.test(p));
    if (kept.length === parts.length) return full;
    removed++;
    return kept.length ? `| fieldsAdd ${kept.map((p) => p.trim()).join(', ')}` : '';
  });

  if (removed > 0) {
    transforms.push({
      kind: 'entity-dim',
      before: 'dt.entity.custom_device_group',
      after: '(dropped)',
      detail:
        'classic custom-device GROUP is an organizational container for old AWS entities — no Smartscape ' +
        'counterpart and no meaning in the new model; kept it out of the grouping/labels so it does not ' +
        'emit a null column or an extra alert grain',
    });
  }
  return out;
}

// ─── Late cleanup: drop by-clause dims the NEW metric key doesn't carry ───
//
// A new-connection key spells out its own dimensions: `cloud.aws.rds.Deadlocks
// .By.DBClusterIdentifier` has exactly one. Classic keys often carried more
// (`…_by_region_dbcluster_identifier_role`), and the classic by-clause named all
// of them. Keeping a dim the key does NOT carry gives a permanently-null column
// AND — because each series in a detector's by-clause is its own alert — the
// wrong alert grain. Reviewers hit exactly this on CPN QA RDS Aurora Deadlocks,
// pruning `by:{Region, DBClusterIdentifier, Role}` down to the dims that exist.
//
// Only bare dimension tokens are pruned. `dt.smartscape.*` (the entity dim),
// `aws.*` (region/account/tags, present on every AWS series), and anything with
// an assignment or call are always kept — they are not metric dimensions.
const NEW_KEY_RE = /`?(cloud\.aws\.[a-z0-9_]+\.[A-Za-z0-9]+\.By\.[A-Za-z0-9._]+)`?/;

function pruneByDimsNotOnKey(input: string, transforms: Transform[], warnings: Warning[]): string {
  // Live code only: a key in a commented-out query (converted like the rest) is
  // not the one the split belongs to. sfz80352 FCZ ZScaler EC2 CPU: a `/* … */`
  // classic block's ec2 key pruned AutoScalingGroupName from the live split of a
  // zscaler key this pattern does not match, and the lookup on it failed.
  const comment = commentMask(input);
  const live = [...input].map((ch, i) => (comment[i] ? (ch === '\n' ? ch : ' ') : ch)).join('');
  const keyM = NEW_KEY_RE.exec(live);
  if (!keyM) return input;
  const dims = new Set(
    keyM[1]!.slice(keyM[1]!.indexOf('.By.') + 4).split('.').map((d) => d.toLowerCase())
  );
  if (dims.size === 0) return input;

  const dropped: string[] = [];
  // ONLY the `by:{}` of a `timeseries` command. The dims in question come from
  // the metric key, so they say nothing about any other command's grouping —
  // and `summarize … by:{timeframe, interval, NetworkIn, NetworkOut, <entity>}`
  // (a real shape: ZScaler EC2 Network Throughput) lists the value columns it
  // must carry through. Pruning those dropped the metric the detector thresholds
  // on, leaving an alert that could never fire. `[^|]` keeps the match inside a
  // single pipeline stage; if it fails to match we simply prune nothing, which
  // is the safe direction.
  const out = input.replace(/\btimeseries\b[^|]*?\bby\s*:\s*\{([^}]*)\}/g, (full, body: string, at: number) => {
    if (comment[at]) return full;
    const parts = splitTopLevel(body).map((p) => p.trim()).filter(Boolean);
    const kept = parts.filter((p) => {
      const bare = p.replace(/`/g, '');
      // keep anything that isn't a plain dimension token
      if (/[=()]/.test(p)) return true;
      // `primary_tags.*` are real dims on the new series too (nic55601:
      // primary_tags.applicationci on 107 of 130 DMLLatency series). Dropping it
      // left BJR - RDS Aurora DML Latency failing FIELD_DOES_NOT_EXIST on its
      // own `| filter primary_tags.applicationci == …` (alert batch-07).
      if (/^dt\./.test(bare) || /^aws\./.test(bare) || /^primary_tags\./.test(bare)) return true;
      // The KEY spells a dimension with underscores (`.By.Cluster_Name`) while
      // the SERIES carries it with spaces (`Cluster Name`). Compare on one
      // normalised form, or a correctly-renamed dimension looks absent from its
      // own key and gets dropped.
      if (dims.has(bare.toLowerCase().replace(/ /g, '_'))) return true;
      dropped.push(bare);
      return false;
    });
    // Classic `Region` is the AWS region, which every new series carries as
    // `aws.region` (nic55601 DocDB ReplicaLag: 64 of 64 series). Alias it rather
    // than drop it — 12 of 999 lower alerts group by Region, and 3 filter on it
    // afterwards, which failed FIELD_DOES_NOT_EXIST once it was pruned
    // (CWE - DocDB ReplicaLag, alert batch-07).
    let aliased = false;
    const regionAt = parts.findIndex((p) => p.replace(/`/g, '') === 'Region');
    if (regionAt >= 0 && dropped.includes('Region')) {
      dropped.splice(dropped.lastIndexOf('Region'), 1);
      kept.splice(Math.min(regionAt, kept.length), 0, 'Region = aws.region');
      aliased = true;
      transforms.push({ kind: 'entity-dim', before: 'Region', after: 'Region = aws.region', detail: 'classic Region dimension → the aws.region every new series carries (aliased, so later references keep working)' });
    }
    if ((kept.length === parts.length && !aliased) || kept.length === 0) return full;
    // `full` spans `timeseries … by:{…}`, so rewrite only its trailing clause.
    return full.replace(/\bby\s*:\s*\{[^}]*\}$/, `by:{${kept.join(', ')}}`);
  });

  if (dropped.length) {
    transforms.push({
      kind: 'entity-dim',
      before: `by:{… ${dropped.join(', ')} …}`,
      after: 'dropped',
      detail: `${keyM[1]} does not carry ${dropped.join(', ')} — kept only the dimensions the new key has`,
    });
    warnings.push({
      kind: 'dim-not-carried',
      text:
        `Removed ${dropped.join(', ')} from the by-clause: the new key ${keyM[1]} does not carry ` +
        `${dropped.length > 1 ? 'those dimensions' : 'that dimension'}, so grouping by ${dropped.length > 1 ? 'them' : 'it'} ` +
        `would produce a null column and change the alert grain. Confirm the remaining grouping is the grain you want.`,
      match: keyM[1],
    });
  }
  return out;
}

/**
 * Flag a final metric key that has NO series on this tenant while a sibling
 * variant does. The lookup's automatic dim-override deliberately skips the
 * verified recipe tier — those keys carry an aggregation/scale calibrated for a
 * specific dimension, so silently repointing them could quietly change the
 * numbers an alert fires on. Staying silent isn't right either: reviewers were
 * left diagnosing empty panels from scratch (reported on AAP:JET —
 * "No data in tenant for cloud.aws.dynamodb.SuccessfulRequestLatency.By.TableName",
 * whose `.By.Operation.TableName` sibling carries 248 series). So we name the
 * populated sibling and let a human make the call.
 */
function warnDeadMetricVariant(input: string, index: RecipeIndex, warnings: Warning[]): void {
  const live = index.liveMetrics;
  if (!live) return;
  const m = NEW_KEY_RE.exec(input);
  if (!m) return;
  const key = m[1]!;
  if ((live.byKey.get(key) ?? 0) > 0) return;
  const stem = key.split('.By.')[0]!;
  const sibs = (live.byBase.get(stem) ?? [])
    .filter((s) => s !== key && (live.byKey.get(s) ?? 0) > 0)
    .sort((a, b) => (live.byKey.get(b) ?? 0) - (live.byKey.get(a) ?? 0));
  if (!sibs.length) return;
  const best = sibs[0]!;
  warnings.push({
    kind: 'dim-variant-override',
    text:
      `${key} has no series on this tenant, but ${best} does (${live.byKey.get(best)} series). ` +
      `This key came from a verified recipe whose aggregation/scale is calibrated for its dimension, so it was ` +
      `NOT repointed automatically — switching to the populated variant may change the values the alert fires on. ` +
      `Confirm which grain you want.`,
    match: key,
  });
}

// ─── Enriched tag reads → the native metric dimension ─────────────────────
//
// `getNodeField(<dim>, "tags:aws")[Key]` matches Key against the resource's real
// AWS tags CASE-SENSITIVELY. Classic queries write whatever case the author
// used, so we faithfully emit `[applicationci]` while the resource is tagged
// `ApplicationCI` — and the read returns null. Silently: the filter matches
// nothing, the column shows blank. Measured on this corpus: 151 such reads
// across 20 dashboards.
//
// Case-correcting the key is not safe — AWS tag keys are case-sensitive and the
// same logical tag exists in several casings at once (`env` on 34,026 lambdas,
// `Env` on 182). The connection sidesteps it by lowercasing tags when it
// enriches them onto the METRIC, so `aws.tags.env` covers every spelling and
// reaches 99.8% of series.
//
// Scope, deliberately narrow:
//   - only in a `timeseries` query — the dimension exists on metric series, not
//     on entity records, so a smartscapeNodes/fetch query must keep the lookup
//   - only for keys the tenant actually enriches (`discover-tags`); substituting
//     a dimension that isn't there would turn a working filter into an empty one
// Assignments keep their own column name (`| fieldsAdd appci = …`), so nothing
// downstream gets renamed.
const TAG_RECORD_READ =
  /getNodeField\(\s*`?dt\.smartscape\.[a-z0-9_]+`?\s*,\s*"tags:aws"\s*\)\s*\[\s*([A-Za-z_][\w-]*)\s*\]/g;

function useEnrichedTagDims(
  input: string,
  index: RecipeIndex,
  transforms: Transform[],
  warnings: Warning[]
): string {
  const enriched = index.enrichedTags;
  if (!enriched || enriched.size === 0) return input;
  if (!/\btimeseries\b/.test(input)) return input;      // metric queries only
  if (/\bsmartscapeNodes\b|\bfetch\s+dt\./.test(input)) return input; // entity query — keep the lookup
  // …and specifically an AWS metric. The connection enriches these tags onto AWS
  // series only: on an APM metric `aws.tags.applicationci` is simply null
  // (tenant-verified against dt.service.request.response_time), so substituting
  // it there would turn a working tag filter into one that matches nothing.
  // A service can legitimately carry `tags:aws` on its ENTITY while its metrics
  // carry no AWS dimensions at all, which is exactly the case that bites.
  if (!/\bcloud\.aws\./.test(input)) return input;

  // WHERE the read sits matters. Inside the timeseries command the enriched tag
  // is a dimension of every series. After it, only the split's columns exist:
  // `… by:{<node>} | filter `aws.tags.env` == "qa"` fails with "The field
  // aws.tags.env doesn't exist" (nic55601 2026-10-27, ARL Kafka MaxOffsetLag,
  // and a minimal RDS repro). There the node's tag record is the right read,
  // with the key in the casing the resources carry (tag-key-casing.ts).
  const cmds = timeseriesCommands(input);
  const splitBody = (c: (typeof cmds)[number]) => {
    const by = topLevelBy(input, c);
    return by ? input.slice(by.open + 1, by.close) : '';
  };
  const placeOf = (at: number): { inside: boolean; split: string } | null => {
    for (const c of cmds) if (at >= c.start && at < c.end) return { inside: true, split: splitBody(c) };
    const before = cmds.filter((c) => c.end <= at).pop();
    return before ? { inside: false, split: splitBody(before) } : null;
  };
  const swapped = new Set<string>();
  const recased = new Set<string>();
  const out = input.replace(TAG_RECORD_READ, (full, key: string, at: number) => {
    if (!enriched.has(key.toLowerCase())) return full;
    const dimName = enrichedTagDimension(key);
    const place = placeOf(at);
    if (place && !place.inside && !place.split.includes(dimName)) {
      const canonical = canonicalTagKey(key);
      if (canonical === key) return full;
      recased.add(`${key} → ${canonical}`);
      return full.replace(/\[\s*[A-Za-z_][\w-]*\s*\]$/, `[${canonical}]`);
    }
    swapped.add(`${key} → ${dimName}`);
    return `\`${dimName}\``;
  });
  if (recased.size) {
    transforms.push({
      kind: 'entity-dim',
      before: 'getNodeField(x, "tags:aws")[key]',
      after: [...recased].map((s) => s.split(' → ')[1]).join(', '),
      detail: 'tag read after the timeseries keeps the node lookup (the enriched dimension is not a column there); key in the casing resources carry',
    });
  }

  if (swapped.size) {
    transforms.push({
      kind: 'entity-dim',
      before: 'getNodeField(x, "tags:aws")[Key]',
      after: [...swapped].map((s) => s.split(' → ')[1]).join(', '),
      detail:
        'read the enriched tag as a native metric dimension instead of a case-sensitive entity lookup ' +
        '(the entity record keys are real-cased, so a differently-cased read returns null)',
    });
    warnings.push({
      kind: 'classic-selector-note',
      text:
        `Tag read${swapped.size > 1 ? 's' : ''} ${[...swapped].join(', ')} now use the enriched metric ` +
        `dimension rather than a tags:aws entity lookup. The connection lowercases enriched tags, so this ` +
        `matches whatever casing the resource used — but it only covers resources whose series carry the ` +
        `tag. Spot-check the row count against the classic tile.`,
    });
  }
  return out;
}

// ─── Classic attributes that survive only inside the aws.object blob ──────
//
// A handful of classic AWS entity attributes have no field on the Smartscape
// node at all. Their data lives in `aws.object`, a raw JSON blob of the AWS
// describe-call — and that blob is SPARSE (absent on many nodes, tenant-probed),
// so we will not auto-generate the lookup+parse: it would produce a query that
// silently drops every resource whose blob is missing.
//
// Emitting a null read and saying nothing is worse though — reviewers hit
// exactly this on CBS - EC2 Dashboard and hand-wrote
//   | lookup [smartScapeNodes "AWS_EC2_INSTANCE"
//             | parse aws.object, "JSON:json"
//             | fields id, instance_type = json[configuration][instanceType]], …
// so we name the path and let them decide whether the coverage is acceptable.
const OBJECT_ONLY_ATTRS: Record<string, string> = {
  awsInstanceType: 'aws.object -> configuration.instanceType',
  awsRuntime: 'aws.object -> configuration.runtime',
  awsSecurityGroup: 'aws.security_group.id (node field) or aws.object',
  awsNameTag: '`tags:aws`[Name]',
};

function warnObjectOnlyAttributes(input: string, warnings: Warning[]): void {
  for (const [attr, where] of Object.entries(OBJECT_ONLY_ATTRS)) {
    if (!new RegExp(`\\b${attr}\\b`).test(input)) continue;
    warnings.push({
      kind: 'dim-not-carried',
      text:
        `\`${attr}\` has no field on the Smartscape node — it reads null. The value lives in ${where}. ` +
        `Note that \`aws.object\` is populated on only some nodes, so a lookup+parse over it will silently ` +
        `drop resources whose blob is missing; check the row count against the classic tile before relying on it.`,
      match: attr,
    });
  }
}

// ─── Classic field names inside getNodeField(dim, "…") ────────────────────
//
// The bare-identifier rename pass only runs when a `fetch` was rewritten to
// `smartscapeNodes`, so a `timeseries` query keeps reading the CLASSIC field
// name — `getNodeField(dt.smartscape.aws_ec2_instance, "awsInstanceId")` reads
// null on the new node. It also wraps dotted replacements in backticks, which is
// right for a bare identifier but produces `"` + "`aws.resource.id`" + `"` when
// the name sits inside a quoted argument.
//
// This handles that form directly: the node type comes from the dimension
// itself, so it works in every query shape, and the field name is substituted
// as a plain quoted string.
const NODE_FIELD_ARG = /getNodeField\(\s*(`?dt\.smartscape\.([a-z0-9_]+)`?)\s*,\s*"([^"]+)"\s*\)/g;

function renameNodeFieldArgs(input: string, transforms: Transform[]): string {
  return input.replace(NODE_FIELD_ARG, (full, dim: string, nodeLower: string, field: string) => {
    const table = ENTITY_FIELD_MAPPINGS_BY_NODE_TYPE[nodeLower.toUpperCase()];
    const hit = table?.find((m) => m.classicField === field);
    if (!hit) return full;
    const repl = `getNodeField(${dim}, "${hit.smartscapeField}")`;
    transforms.push({
      kind: 'entity-dim',
      before: `getNodeField(…, "${field}")`,
      after: `getNodeField(…, "${hit.smartscapeField}")`,
      detail: `${nodeLower.toUpperCase()} field rename${hit.notes ? ` (${hit.notes})` : ''}`,
    });
    return repl;
  });
}
