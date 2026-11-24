import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { envIdFromBaseUrl, sanitizeEnvId } from './env-id.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** Repo root: `tools/src/lib/paths.ts` → up three levels. */
export const REPO_ROOT = resolve(here, '..', '..', '..');

export const REFERENCE_AWS_METRICS = resolve(
  REPO_ROOT,
  'reference',
  'docs',
  'dac-aws-to-2ndgen-metrics.json'
);

/**
 * The AWS cloud-migration skill's reference dir. NOTE (2026-06-16): the product
 * team relocated the original `dt-migration/` skill to
 * `product-ai-knowledgebase/dt-migration-cloud/` (and added a separate, general
 * `dt-migration/` + `dt-dql-essentials/` alongside it). The AWS metric/entity
 * reference JSON lives under the cloud skill.
 */
const SKILL_CLOUD_REFS = resolve(
  REPO_ROOT,
  'product-ai-knowledgebase',
  'dt-migration-cloud',
  'references'
);

/**
 * Fresh DAC AWS metrics mapping shipped with the dt-migration-cloud skill. This
 * is the same shape as REFERENCE_AWS_METRICS but refreshed alongside the
 * skill — prefer it as the primary mapping source when present.
 */
export const SKILL_DAC_AWS_METRICS = resolve(SKILL_CLOUD_REFS, 'dac-aws-to-2ndgen-metrics.json');

/**
 * ~117 hand-curated AWS metric abbreviations from the dt-migration-cloud skill
 * (`cloud.aws.alb.bytes`, `cloud.aws.aurora.*_by_role`, `cloud.aws.eccustom.*`,
 * etc.). Dynatrace shorthands that don't algorithmically derive from
 * CloudWatch; the DAC normalization chain will never resolve them.
 */
export const SKILL_MANUAL_AWS_METRICS = resolve(SKILL_CLOUD_REFS, 'manual-metric-mappings.json');

/**
 * ~5,709 pre-resolved AWS metric mappings shipped with the dt-migration-cloud
 * skill — output of the skill team's own normalization chain (selector-strip,
 * dt.cloud→builtin:cloud, dimension-suffix strip, service-segment scan).
 * Catches keys our local DAC normalization misses, especially lowercased
 * ext: keys and Cassandra-shape `builtin:aws.X` shapes.
 */
export const SKILL_PER_KEY_AWS_METRICS = resolve(SKILL_CLOUD_REFS, 'per-key-mappings.json');

export const REFERENCE_AZURE_METRICS = resolve(
  REPO_ROOT,
  'reference',
  'docs',
  'dac-azure-to-2ndgen-metrics.json'
);

export const REFERENCE_AWS_ENTITIES = resolve(
  REPO_ROOT,
  'reference',
  'docs',
  'dac-aws-to-2ndgen-entities.json'
);

export const REFERENCE_EOL_SERVICES = resolve(
  REPO_ROOT,
  'reference',
  'docs',
  'end-of-life-services.json'
);

export const PYTHON_AWS_MAPPING = resolve(
  REPO_ROOT,
  'mappings',
  'aws_mapping.json'
);

/** Root of all generated output. Tenant-scoped runs land in subdirectories. */
export const OUT_DIR = resolve(REPO_ROOT, 'tools', 'out');

/**
 * Output for tenant-independent artifacts (e.g. `build-mapping`, which reads
 * DAC reference files, not a live tenant). Kept separate from per-tenant data
 * so it's obvious these don't belong to any one environment.
 */
export const SHARED_OUT_DIR = resolve(OUT_DIR, 'shared');

// envIdFromBaseUrl (nic55601.apps.dynatrace.com → "nic55601") lives in env-id.ts,
// which has no Node imports, so the release app can bundle it.
export { envIdFromBaseUrl } from './env-id.ts';

/**
 * Resolve the output directory for a command that talks to a tenant.
 *
 *   - An explicit `override` (the `--out-dir` flag) always wins, verbatim.
 *   - An explicit `env` label (the `--env` flag) is used as the subdirectory.
 *   - Otherwise the env id is derived from `baseUrl`.
 *
 * Result is always `tools/out/<envId>` unless overridden, so two tenants
 * never write to the same place.
 */
export function tenantOutDir(opts: {
  baseUrl?: string;
  env?: string;
  override?: string;
}): string {
  if (opts.override) return resolve(opts.override);
  const envId = opts.env
    ? sanitizeEnvId(opts.env)
    : opts.baseUrl
      ? envIdFromBaseUrl(opts.baseUrl)
      : 'unknown-tenant';
  return resolve(OUT_DIR, envId);
}
