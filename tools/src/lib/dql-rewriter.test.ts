import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildPullIndex } from './metric-streams.ts';
import { rewriteDql, isBlockingWarning } from './dql-rewriter.ts';
import { lintQuery } from './output-lint.ts';
import type {
  CompositeFormula,
  DetectedRecipe,
  MappingEntry,
  RecipeIndex,
} from './recipe-lookup.ts';

function buildIndex(entries: MappingEntry[]): RecipeIndex {
  const byClassicId = new Map<string, MappingEntry>();
  const byDqlClassicKey = new Map<string, MappingEntry>();
  for (const e of entries) {
    byClassicId.set(e.classicMetricId, e);
    // Build the corresponding dt.cloud.aws.* key the same way the real loader does.
    const builtinSuffix = e.classicMetricId.replace(/^builtin:/, '');
    const dqlKey =
      'dt.' + builtinSuffix.split('.').map((p) => p.replace(/(?<!^)(?=[A-Z])/g, '_').toLowerCase()).join('.');
    byDqlClassicKey.set(dqlKey, e);
  }
  return { byClassicId, byDqlClassicKey };
}

const cpuRecipe: DetectedRecipe = {
  classicAggregation: 'avg',
  newAggregation: 'avg',
  newAggregationMode: 'raw',
  scale: 1.0006,
  verdict: 'exact-fit',
  pearsonR: 0.992,
  residualSmape: 0.05,
  source: 'detect-per-resource',
};

const netRxRecipe: DetectedRecipe = {
  classicAggregation: 'avg',
  newAggregation: 'sum',
  newAggregationMode: 'per_second',
  scale: 0.97,
  verdict: 'exact-fit',
  pearsonR: 0.999,
  residualSmape: 0.01,
};

const throttleWriteRecipe: DetectedRecipe = {
  classicAggregation: 'sum',
  newAggregation: 'sum',
  newAggregationMode: 'raw',
  scale: 2.0,
  verdict: 'exact-fit',
  pearsonR: 1.0,
  residualSmape: 0,
};

const cpuEntry: MappingEntry = {
  service: 'EC2',
  classicMetricId: 'builtin:cloud.aws.ec2.cpu.usage',
  newDtMetricKey: 'cloud.aws.ec2.CPUUtilization.By.InstanceId',
  detectedRecipe: cpuRecipe,
};

const netRxEntry: MappingEntry = {
  service: 'EC2',
  classicMetricId: 'builtin:cloud.aws.ec2.net.rx',
  newDtMetricKey: 'cloud.aws.ec2.NetworkIn.By.InstanceId',
  detectedRecipe: netRxRecipe,
};

const throttleWriteEntry: MappingEntry = {
  service: 'DynamoDB',
  classicMetricId: 'builtin:cloud.aws.dynamo.throttledEvents.write',
  newDtMetricKey: 'cloud.aws.dynamodb.WriteThrottleEvents.By.TableName',
  detectedRecipe: throttleWriteRecipe,
};

const compositeFormula: CompositeFormula = {
  classicMetricId: 'builtin:cloud.aws.dynamo.capacityUnits.read',
  formula: '(consumed / provisioned) * 100',
  components: [
    {
      role: 'consumed',
      newDtMetricKey: 'cloud.aws.dynamodb.ConsumedReadCapacityUnits.By.TableName',
      newAggregation: 'sum',
    },
    {
      role: 'provisioned',
      newDtMetricKey: 'cloud.aws.dynamodb.ProvisionedReadCapacityUnits.By.TableName',
      newAggregation: 'avg',
    },
  ],
  verified: false,
  verificationNotes: 'unverified — empirical test failed',
};

const capacityEntry: MappingEntry = {
  service: 'DynamoDB',
  classicMetricId: 'builtin:cloud.aws.dynamo.capacityUnits.read',
  compositeFormula,
};

describe('rewriteDql — metric key swap (basic)', () => {
  it('replaces classic metric key, keeps aggregation when recipe matches', () => {
    const idx = buildIndex([cpuEntry]);
    const r = rewriteDql(
      'timeseries cpu = avg(builtin:cloud.aws.ec2.cpu.usage)',
      idx
    );
    assert.match(r.rewritten, /avg\(`cloud\.aws\.ec2\.CPUUtilization\.By\.InstanceId`\)/);
    assert.equal(r.transforms[0]?.kind, 'metric-key');
  });

  it('emits clean agg call for per_second recipe + warns to apply division as a pipeline step', () => {
    const idx = buildIndex([netRxEntry]);
    const r = rewriteDql('timeseries x = avg(builtin:cloud.aws.ec2.net.rx)', idx);
    // Clean agg call — no inline arithmetic (DQL rejects that).
    assert.match(r.rewritten, /sum\(`cloud\.aws\.ec2\.NetworkIn\.By\.InstanceId`\)/);
    assert.doesNotMatch(r.rewritten, /\/ 300/);
    assert.doesNotMatch(r.rewritten, /\* 0\.97/);
    // Warning describes the post-aggregation math.
    const w = r.warnings.find((w) => /post-aggregation math/.test(w.text));
    assert.ok(w);
    assert.match(w!.text, /divide by bucket-interval seconds/);
    assert.match(w!.text, /multiply by scale 0\.97/);
  });

  it('emits clean agg call for non-1 scale + warns', () => {
    const idx = buildIndex([throttleWriteEntry]);
    const r = rewriteDql('timeseries x = sum(builtin:cloud.aws.dynamo.throttledEvents.write)', idx);
    assert.match(r.rewritten, /sum\(`cloud\.aws\.dynamodb\.WriteThrottleEvents\.By\.TableName`\)/);
    assert.doesNotMatch(r.rewritten, /\* 2/);
    const w = r.warnings.find((w) => /post-aggregation math/.test(w.text));
    assert.ok(w);
    assert.match(w!.text, /multiply by scale 2/);
  });

  it('skips unmodified scale=1 (no scale wrapper)', () => {
    const idx = buildIndex([cpuEntry]); // cpuRecipe scale=1.0006 → diff < 0.05, no wrap
    const r = rewriteDql('timeseries x = avg(builtin:cloud.aws.ec2.cpu.usage)', idx);
    // Should NOT contain `* 1` wrapper
    assert.doesNotMatch(r.rewritten, /\*\s*1\.\d+/);
  });
});

describe('rewriteDql — entity dimension swap', () => {
  it('replaces dt.entity.ec2_instance with dt.smartscape.aws_ec2_instance', () => {
    const idx = buildIndex([cpuEntry]);
    const r = rewriteDql(
      'timeseries avg(builtin:cloud.aws.ec2.cpu.usage), by:{ dt.entity.ec2_instance }',
      idx
    );
    assert.match(r.rewritten, /by:\{ dt\.smartscape\.aws_ec2_instance \}/);
    const dimTransforms = r.transforms.filter((t) => t.kind === 'entity-dim');
    assert.equal(dimTransforms.length, 1);
    assert.equal(dimTransforms[0]?.after, 'dt.smartscape.aws_ec2_instance');
  });

  it('preserves backtick quoting style for special-char entity types', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(some_metric), by:{ `dt.entity.cloud:aws:applicationelb` }',
      idx
    );
    assert.match(r.rewritten, /`dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer`/);
  });

  it('warns on unknown entity types and leaves them alone', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(some_metric), by:{ dt.entity.totally_unknown }',
      idx
    );
    assert.match(r.rewritten, /dt\.entity\.totally_unknown/);
    assert.ok(r.warnings.some((w) => w.kind === 'unmapped-entity-type'));
  });

  it('leaves non-AWS host_group untouched with a non-blocking non-aws-entity note', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(x), by:{ dt.entity.host_group }',
      idx
    );
    assert.match(r.rewritten, /dt\.entity\.host_group/);
    assert.ok(r.warnings.some((w) => w.kind === 'non-aws-entity'));
    assert.equal(isBlockingWarning('non-aws-entity'), false);
  });
});

describe('rewriteDql — reviewer-feedback fixes (entity.name / tags / region)', () => {
  it('entityAttr(x,"entity.name") → getNodeName(x), not getNodeField', () => {
    const r = rewriteDql(
      'timeseries { count(some_metric) }, by:{ dt.entity.aws_application_load_balancer }, filter: { matchesValue(entityAttr(dt.entity.aws_application_load_balancer, "entity.name"), "*ccl*") }',
      buildIndex([])
    );
    assert.match(r.rewritten, /matchesValue\(getNodeName\(dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer\), "\*ccl\*"\)/);
    assert.doesNotMatch(r.rewritten, /getNodeField\([^)]*"entity\.name"\)/);
  });

  it('AWS tag literal filter in(tags,"[AWS]Key:val") → tags[Key] == "val"', () => {
    const r = rewriteDql(
      'timeseries { avg(x) }, by:{ dt.entity.dynamo_db_table }, filter: in(entityAttr(dt.entity.dynamo_db_table, "tags"), "[AWS]ApplicationCI:fbs")',
      buildIndex([])
    );
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_dynamodb_table, "tags:aws"\)\[ApplicationCI\] == "fbs"/);
    assert.doesNotMatch(r.rewritten, /in\(getNodeField/);
  });

  it('AWS tag concat filter via a tags var → tags[Key] == $Var (both arg orders)', () => {
    const r = rewriteDql(
      'timeseries requests = avg(x), by:{dt.entity.aws_application_load_balancer}\n| fieldsAdd tags = entityAttr(dt.entity.aws_application_load_balancer, "tags")\n| filter in(concat("[AWS]ApplicationCI:", $ApplicationCI), tags) and in(tags, concat("[AWS]env:", $Env))',
      buildIndex([])
    );
    assert.match(r.rewritten, /tags\[ApplicationCI\] == \$ApplicationCI/);
    assert.match(r.rewritten, /tags\[env\] == \$Env/);
    assert.doesNotMatch(r.rewritten, /in\(concat/);
  });

  it('does NOT touch a bare `tags` not sourced from an AWS tag record (span safety)', () => {
    const q = 'fetch spans | filter in(tags, "[AWS]ApplicationCI:fbs")';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /in\(tags, "\[AWS\]ApplicationCI:fbs"\)/); // unchanged
  });

  it('region from ARN split (splitString(arn,":")[3]) → aws.region field', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.dynamo_db_table }\n| fieldsAdd arn=entityAttr(dt.entity.dynamo_db_table, "arn")\n| fieldsAdd region = splitString(arn, ":")[3]',
      buildIndex([])
    );
    assert.match(r.rewritten, /region = getNodeField\(dt\.smartscape\.aws_dynamodb_table, "aws\.region"\)/);
    assert.doesNotMatch(r.rewritten, /splitString\(arn, ":"\)\[3\]/);
  });

  it('drops the now-dead arn fieldsAdd once region uses aws.region (standalone stage)', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.dynamo_db_table }\n| fieldsAdd arn=entityAttr(dt.entity.dynamo_db_table, "arn")\n| fieldsAdd region = splitString(arn, ":")[3]\n| filter in(region,$Region)',
      buildIndex([])
    );
    assert.doesNotMatch(r.rewritten, /"arn"/); // arn fieldsAdd removed
    assert.match(r.rewritten, /region = getNodeField\(dt\.smartscape\.aws_dynamodb_table, "aws\.region"\)/);
  });

  it('keeps the arn fieldsAdd (renamed to aws.arn) when arn is still referenced elsewhere', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.dynamo_db_table }\n| fieldsAdd arn=entityAttr(dt.entity.dynamo_db_table, "arn")\n| fieldsAdd region = splitString(arn, ":")[3]\n| fields arn, region',
      buildIndex([])
    );
    assert.match(r.rewritten, /arn=getNodeField\(dt\.smartscape\.aws_dynamodb_table, "aws\.arn"\)/);
  });

  it('renames getNodeField(x,"arn") → "aws.arn" (bare arn reads null on new side)', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.aws_lambda_function }\n| fieldsAdd a = entityAttr(dt.entity.aws_lambda_function, "arn")\n| fields a',
      buildIndex([])
    );
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_lambda_function, "aws\.arn"\)/);
    assert.doesNotMatch(r.rewritten, /"arn"\)/);
  });

  it('splitString(arn,":")[4] → aws.account.id field', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.aws_lambda_function }\n| fieldsAdd arn = entityAttr(dt.entity.aws_lambda_function,"arn")\n| fieldsAdd account = splitString(arn, ":")[4]',
      buildIndex([])
    );
    assert.match(r.rewritten, /account = getNodeField\(dt\.smartscape\.aws_lambda_function, "aws\.account\.id"\)/);
  });

  it('dt.smartscape.X.entity.name (dim field path) → getNodeName(X)', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.aws_application_load_balancer }\n| filter contains(dt.entity.aws_application_load_balancer.entity.name, "aap")',
      buildIndex([])
    );
    assert.match(r.rewritten, /contains\(getNodeName\(dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer\), "aap"\)/);
  });

  it('dangling dt.smartscape.aws_account column → the account-name column (credential collapse)', () => {
    const r = rewriteDql(
      'timeseries avg = avg(cloud.aws.lambda.invocations_sum), by:{dt.entity.custom_device = dt.source_entity}\n| fieldsAdd dt.entity.aws_credentials = entityAttr(dt.entity.custom_device, "accessible_by")[dt.entity.aws_credentials][0]\n| fieldsAdd awsAccount = lower(entityName(dt.entity.aws_credentials))\n| fields name, dt.entity.custom_device, dt.entity.aws_credentials',
      buildIndex([])
    );
    // Native-dim path (Pass 0.6): the dangling credential column resolves to the
    // native aws.account.name dim, not a nonexistent bare account.name.
    assert.match(r.rewritten, /\| fields name, dt\.smartscape\.aws_lambda_function, aws\.account\.name/);
    assert.doesNotMatch(r.rewritten, /dt\.smartscape\.aws_account/);
    assert.doesNotMatch(r.rewritten, /(?<!aws\.)\baccount\.name\b/);
  });

  it('casts a smartscape ID dim in an in() filter to toString (compares vs string values)', () => {
    const r = rewriteDql(
      'timeseries sum(cloud.aws.sqs.number_of_empty_receives_sum), by:{ dt.entity.custom_device }, filter: in(dt.entity.custom_device, $custom_device_ids)',
      buildIndex([])
    );
    // grouping dim untouched; filter dim cast
    assert.match(r.rewritten, /by:\{ dt\.smartscape\.aws_sqs_queue \}/);
    assert.match(r.rewritten, /filter: in\(toString\(dt\.smartscape\.aws_sqs_queue\), \$custom_device_ids\)/);
  });

  it('does NOT cast, and leaves the dim classic, when a selector survives', () => {
    // A classicEntitySelector that pass 1.5 could not translate stays classic,
    // and so must its dimension. `in(dt.smartscape.X, classicEntitySelector(…))`
    // matches a Smartscape id against classic entity ids — it parses and
    // returns nothing. Seen live on EXJ AWS Lambda across 19 tiles, where the
    // selector was built with concat() so the translator had to bail.
    const r = rewriteDql(
      'timeseries avg(cloud.aws.ec2.cpu.usage), by:{ dt.entity.ec2_instance }, filter: in(dt.entity.ec2_instance, classicEntitySelector("type(EC2_INSTANCE)"))',
      buildIndex([])
    );
    assert.match(r.rewritten, /in\(dt\.entity\.ec2_instance, classicEntitySelector/);
    assert.doesNotMatch(r.rewritten, /in\(dt\.smartscape\.[\w.]+, classicEntitySelector/);
    assert.doesNotMatch(r.rewritten, /toString/);
    // The grouping dim outside the selector still converts.
    assert.match(r.rewritten, /by:\{ dt\.smartscape\.aws_ec2_instance \}/);
  });

  it('dedupes a duplicate grouping dim in a by:{} clause (FIELD_SPECIFIED_TWICE)', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.dynamo_db_table }\n| summarize sum(y), by:{Table, dt.entity.dynamo_db_table, dt.entity.dynamo_db_table}',
      buildIndex([])
    );
    const by = r.rewritten.match(/by:\{([^}]*)\}/g)?.pop() ?? '';
    assert.equal((by.match(/dt\.smartscape\.aws_dynamodb_table/g) ?? []).length, 1);
  });

  it('names a bare getNodeName/getNodeField fieldsAdd operand (was nameless → invalid)', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{dt.entity.aws_application_load_balancer}\n| fieldsAdd dt.entity.aws_application_load_balancer.tags, dt.entity.aws_application_load_balancer.entity.name',
      buildIndex([])
    );
    assert.match(r.rewritten, /`dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer\.tags` = getNodeField\([^)]*"tags:aws"\)/);
    assert.match(r.rewritten, /`dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer\.name` = getNodeName\(/);
    // no bare function-call operand remains (fieldsAdd ... getNodeField without =)
    assert.doesNotMatch(r.rewritten, /fieldsAdd\s+getNodeField/);
  });

  it('leaves an already-named fieldsAdd operand untouched', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{dt.entity.aws_lambda_function}\n| fieldsAdd nm = entityName(dt.entity.aws_lambda_function)',
      buildIndex([])
    );
    assert.match(r.rewritten, /fieldsAdd nm = getNodeName\(dt\.smartscape\.aws_lambda_function\)/);
  });

  it('leaves dt.smartscape.aws_account alone when no account-name column is resolvable', () => {
    // No AWS_ACCOUNT lookup / account.name in the query → can't resolve → no-op.
    const r = rewriteDql('timeseries {avg(x)}, by:{ dt.entity.aws_credentials }\n| fields dt.entity.aws_credentials', buildIndex([]));
    assert.match(r.rewritten, /dt\.smartscape\.aws_account/);
  });

  it('dt.smartscape.X.tags field-access + [AWS] filter → getNodeField tags:aws key compare', () => {
    const r = rewriteDql(
      'timeseries requests = avg(dt.cloud.aws.alb.requests), by:{dt.entity.aws_application_load_balancer}\n| filter in(concat("[AWS]ApplicationCI:", $ApplicationCI), dt.entity.aws_application_load_balancer.tags)',
      buildIndex([])
    );
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer, "tags:aws"\)\[ApplicationCI\] == \$ApplicationCI/);
    assert.doesNotMatch(r.rewritten, /\.tags\b(?!:)/);
  });

  it('does NOT touch splitString(x,":")[3] when x is not a traced ARN var (safety)', () => {
    const r = rewriteDql('fetch dt.entity.aws_lambda_function | fieldsAdd region = splitString(other, ":")[3]', buildIndex([]));
    assert.match(r.rewritten, /splitString\(other, ":"\)\[3\]/);
  });

  it('region from a lookup-prefixed device.customProperties[REGION_NAME] → node aws.region', () => {
    const r = rewriteDql(
      'timeseries {sum(x)}, by:{dt.entity.dynamo_db_table = dt.source_entity}\n| lookup [fetch dt.entity.dynamo_db_table | fields name, id], sourceField:dt.entity.dynamo_db_table, lookupField:id, prefix:"device."\n| fieldsAdd region = device.customProperties[REGION_NAME]',
      buildIndex([])
    );
    assert.match(r.rewritten, /region = getNodeField\(dt\.smartscape\.aws_dynamodb_table, "aws\.region"\)/);
    assert.doesNotMatch(r.rewritten, /customProperties/);
  });

  it('region from customProperties[REGION_NAME] → aws.region field', () => {
    const r = rewriteDql(
      'timeseries max(x), by:{ dt.entity.aws_lambda_function }\n| fieldsAdd region = entityAttr(dt.entity.aws_lambda_function, "customProperties")[REGION_NAME]',
      buildIndex([])
    );
    assert.match(r.rewritten, /region = getNodeField\(dt\.smartscape\.aws_lambda_function, "aws\.region"\)/);
    assert.doesNotMatch(r.rewritten, /customProperties/);
  });

  it('dedupes a duplicate column when two classic entities collapse to one node type', () => {
    const r = rewriteDql(
      'timeseries {avg(x)}, by:{ dt.entity.dynamo_db_table }\n| fields timeframe, dt.entity.dynamo_db_table, dt.entity.dynamo_db_table, appci',
      buildIndex([])
    );
    const matches = r.rewritten.match(/dt\.smartscape\.aws_dynamodb_table/g) ?? [];
    // one in the by-clause + exactly one left in the fields clause (dup removed)
    assert.equal(matches.length, 2);
  });
});

describe('rewriteDql — flags constructs needing manual migration', () => {
  it('translates a complete classicEntitySelector tag filter and flags it NON-blocking', () => {
    const idx = buildIndex([cpuEntry]);
    const r = rewriteDql(
      'timeseries avg(builtin:cloud.aws.ec2.cpu.usage), filter:{ in(dt.entity.ec2_instance, classicEntitySelector("type(ec2_instance),tag(env:prod)")) }',
      idx
    );
    // The tag predicate translated (complete) → getNodeField tags:aws clause.
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_ec2_instance, "tags:aws"\)\[env\] == "prod"/);
    assert.doesNotMatch(r.rewritten, /classicEntitySelector/);
    // The "assumed aws context" advisory is emitted as a NON-blocking note, not
    // a blocking classic-entity-selector.
    const note = r.warnings.find((w) => w.kind === 'classic-selector-note');
    assert.ok(note);
    assert.match(note.reference ?? '', /mass-data-filtering/);
    assert.ok(!r.warnings.some((w) => w.kind === 'classic-entity-selector'));
    assert.ok(!isBlockingWarning('classic-selector-note'));
  });

  it('disambiguates a custom_device classicEntitySelector via the metric service', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries sum(cloud.aws.rds.database_connections_sum), filter:{in(dt.entity.custom_device,classicEntitySelector("type(custom_device),tag(\\"[AWS]ApplicationCI:dys\\")"))}, by:{dt.entity.custom_device}',
      idx
    );
    // custom_device resolves to the RDS instance node via the cloud.aws.rds.* key.
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_rds_dbinstance, "tags:aws"\)\[ApplicationCI\] == "dys"/);
    assert.doesNotMatch(r.rewritten, /classicEntitySelector/);
    // Explicit [AWS] context → no advisory note, and definitely not blocking.
    assert.ok(!r.warnings.some((w) => w.kind === 'classic-entity-selector'));
  });

  it('keeps an INCOMPLETE classicEntitySelector (dropped predicate) blocking', () => {
    const idx = buildIndex([cpuEntry]);
    // entityId() has no Smartscape equivalent → dropped → filter incomplete.
    const r = rewriteDql(
      'timeseries avg(builtin:cloud.aws.ec2.cpu.usage), filter:{ in(dt.entity.ec2_instance, classicEntitySelector("type(ec2_instance),entityId(\\"EC2_INSTANCE-ABC\\")")) }',
      idx
    );
    assert.ok(r.warnings.some((w) => w.kind === 'classic-entity-selector'));
  });

  it('translates entityName(x) to getNodeName(x) for an AWS entity', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fields name = entityName(dt.entity.ec2_instance)', idx);
    assert.match(r.rewritten, /getNodeName\(dt\.smartscape\.aws_ec2_instance\)/);
    assert.doesNotMatch(r.rewritten, /entityName/);
  });

  it('leaves entityName on a non-AWS entity (host) classic', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fields name = entityName(dt.entity.host)', idx);
    assert.match(r.rewritten, /entityName\(dt\.entity\.host\)/);
    assert.doesNotMatch(r.rewritten, /getNodeName/);
  });

  it('translates entityAttr(x, "f") to getNodeField(x, "f") for a generic field', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fields nm = entityAttr(dt.entity.aws_lambda_function, "detected_name")',
      idx
    );
    assert.match(
      r.rewritten,
      /getNodeField\(dt\.smartscape\.aws_lambda_function, "detected_name"\)/
    );
    assert.doesNotMatch(r.rewritten, /entityAttr/);
  });

  it('drops type: argument from entityName per skill rule (AWS entity)', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fields name = entityName(dt.entity.ec2_instance, type:"dt.entity.ec2_instance")',
      idx
    );
    assert.match(r.rewritten, /getNodeName\(dt\.smartscape\.aws_ec2_instance\)/);
    assert.doesNotMatch(r.rewritten, /type:/);
  });

  it('translates simple <edge>[dt.entity.X] to references[<edge>.<x>] for AWS entities', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.ec2_instance | fieldsAdd az = belongs_to[dt.entity.aws_availability_zone]',
      idx
    );
    // fetch restructure + bracket translation (edge may be validator-substituted)
    assert.match(r.rewritten, /smartscapeNodes AWS_EC2_INSTANCE/);
    assert.match(r.rewritten, /references\[\w+\.aws_availability_zone\]/);
  });

  it('relationship-bracket validator substitutes edge when classic name is wrong for source-target pair', () => {
    const idx = buildIndex([]);
    // EC2 instance -> aws_availability_zone is `runs_on` in Smartscape, not `belongs_to`.
    const r = rewriteDql(
      'fetch dt.entity.ec2_instance | fieldsAdd az = belongs_to[dt.entity.aws_availability_zone]',
      idx
    );
    assert.match(r.rewritten, /references\[runs_on\.aws_availability_zone\]/);
    assert.ok(
      r.warnings.some((w) => /substituting "runs_on"/i.test(w.text))
    );
  });

  it('flags hardcoded classic ID literals', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'filter:{ id == "EC2_INSTANCE-A1A38D1D1C747BC2" }',
      idx
    );
    assert.ok(r.warnings.some((w) => w.kind === 'classic-id-literal'));
  });
});

describe('rewriteDql — composite formulas', () => {
  it('flags composite-formula metrics with the formula spec and unverified note', () => {
    const idx = buildIndex([capacityEntry]);
    const r = rewriteDql(
      'timeseries util = avg(builtin:cloud.aws.dynamo.capacityUnits.read)',
      idx
    );
    // Original metric reference should NOT have been replaced.
    assert.match(r.rewritten, /builtin:cloud\.aws\.dynamo\.capacityUnits\.read/);
    const w = r.warnings.find((w) => w.kind === 'composite-formula-needed');
    assert.ok(w);
    assert.match(w.text, /consumed \/ provisioned/);
    assert.match(w.text, /UNVERIFIED/);
  });
});

describe('rewriteDql — fetch restructure (Situation 3)', () => {
  it('rewrites fetch dt.entity.X to smartscapeNodes <TYPE>', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fetch dt.entity.ec2_instance | fields entity.name, id', idx);
    assert.match(r.rewritten, /smartscapeNodes AWS_EC2_INSTANCE/);
    assert.doesNotMatch(r.rewritten, /fetch dt\.entity/);
  });

  it('translates entity.name to bare name when fetch was restructured', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.ec2_instance | fields entity.name, id',
      idx
    );
    assert.match(r.rewritten, /\bname\b/);
    assert.doesNotMatch(r.rewritten, /entity\.name/);
  });

  it('leaves entity.name alone when no fetch was restructured', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(x), by:{entity.name}', idx);
    assert.match(r.rewritten, /entity\.name/);
  });

  it('leaves non-AWS fetch dt.entity.host_group untouched (non-aws-entity)', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fetch dt.entity.host_group | fields id', idx);
    assert.match(r.rewritten, /fetch dt\.entity\.host_group/);
    assert.ok(r.warnings.some((w) => w.kind === 'non-aws-entity'));
  });

  it('translates fetch dt.entity.custom_device | filter entity.type == "cloud:aws:lambda" to smartscapeNodes AWS_LAMBDA_FUNCTION', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.custom_device\n| filter entity.type == "cloud:aws:lambda"\n| fields id',
      idx
    );
    assert.match(r.rewritten, /smartscapeNodes AWS_LAMBDA_FUNCTION/);
    assert.doesNotMatch(r.rewritten, /custom_device/);
    assert.doesNotMatch(r.rewritten, /entity\.type\s*==\s*"cloud:aws:lambda"/);
  });

  it('flags custom_device fetch when the entity.type service has no node type', () => {
    const idx = buildIndex([]);
    // cloud:aws:elb (classic ELBv1) has no new-connection equivalent per the
    // DAC entities reference — a stable "genuinely unmapped" example.
    const r = rewriteDql(
      'fetch dt.entity.custom_device | filter entity.type == "cloud:aws:elb"',
      idx
    );
    // Unresolvable → left classic, flagged NON-blockingly: the reference still
    // runs, so it is one thing for a human to revisit rather than grounds for
    // rebuilding the whole asset by hand.
    assert.match(r.rewritten, /custom_device/);
    assert.ok(r.warnings.some((w) => w.kind === 'entity-not-planned'));
    assert.ok(!r.warnings.some((w) => isBlockingWarning(w.kind)), 'must not block the asset');
  });

  it('leaves non-AWS cloud_application (Kubernetes) untouched', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(x), by:{dt.entity.cloud_application}',
      idx
    );
    // K8s workload — out of AWS scope; left classic (no k8s_* swap, no ambiguous warning).
    assert.match(r.rewritten, /dt\.entity\.cloud_application/);
    assert.doesNotMatch(r.rewritten, /dt\.smartscape\.k8s/);
    assert.ok(r.warnings.some((w) => w.kind === 'non-aws-entity'));
  });

  it('leaves non-AWS kubernetes_cluster / cloud_application_instance / container_group_instance untouched', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(x), by:{dt.entity.kubernetes_cluster, dt.entity.cloud_application_instance, dt.entity.container_group_instance}',
      idx
    );
    assert.match(r.rewritten, /dt\.entity\.kubernetes_cluster/);
    assert.match(r.rewritten, /dt\.entity\.cloud_application_instance/);
    assert.match(r.rewritten, /dt\.entity\.container_group_instance/);
    assert.doesNotMatch(r.rewritten, /dt\.smartscape\.(k8s|container)/);
    assert.ok(r.warnings.some((w) => w.kind === 'non-aws-entity'));
  });

  it('leaves an APM/process tile entirely classic (the CLS tile-106 case)', () => {
    // process_group_instance → PROCESS is non-AWS; converting it produced clean
    // DQL that failed at runtime (ENRICHMENT_FUNCTION_TABLE_SIZE). Leave it all.
    const idx = buildIndex([]);
    const q =
      'timeseries {cpu = avg(dt.process.cpu.usage)}, by:{dt.entity.process_group_instance}\n' +
      '| fieldsRename id = dt.entity.process_group_instance\n' +
      '| fieldsAdd Service = entityName(id, type:"dt.entity.process_group_instance")';
    const r = rewriteDql(q, idx);
    assert.match(r.rewritten, /by:\{dt\.entity\.process_group_instance\}/);
    assert.match(r.rewritten, /entityName\(id, type:"dt\.entity\.process_group_instance"\)/);
    assert.doesNotMatch(r.rewritten, /dt\.smartscape\.process/);
    assert.doesNotMatch(r.rewritten, /getNodeName/);
    assert.ok(r.warnings.some((w) => w.kind === 'non-aws-entity'));
    assert.ok(!r.warnings.some((w) => isBlockingWarning(w.kind)), 'non-AWS content must not be blocking');
  });

  it('renames classic AWS_ACCOUNT field awsAccountId to aws.account.id when fetch was restructured', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.aws_credentials\n| fields account = entity.name, awsAccountId, id',
      idx
    );
    assert.match(r.rewritten, /smartscapeNodes AWS_ACCOUNT/);
    assert.match(r.rewritten, /aws\.account\.id/);
    assert.doesNotMatch(r.rewritten, /\bawsAccountId\b/);
  });

  it('renames classic AWS_RDS_DBINSTANCE field rdsEngine to `db.system` with backticks', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.relational_database_service | fields rdsEngine | dedup rdsEngine',
      idx
    );
    assert.match(r.rewritten, /smartscapeNodes AWS_RDS_DBINSTANCE/);
    // Dotted Smartscape names must be backtick-quoted — otherwise DQL parses
    // `lookup.db.system` as nested member access.
    assert.match(r.rewritten, /`db\.system`/);
    assert.doesNotMatch(r.rewritten, /\brdsEngine\b/);
  });

  it('does not rename dashboard variable references like $rdsEngine, but warns', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.relational_database_service | fields rdsEngine | filter in($rdsEngine, rdsEngine)',
      idx
    );
    // $rdsEngine left alone (variable refs keep their declared name).
    assert.match(r.rewritten, /\$rdsEngine/);
    // bare rdsEngine swapped.
    assert.match(r.rewritten, /`db\.system`/);
    // a warning surfaces about the variable name now diverging from the field.
    assert.ok(
      r.warnings.some((w) => /\$rdsEngine/.test(w.text) && /variable/i.test(w.text))
    );
  });

  it('renames lookup.<classic> accessor to lookup.<smartscape> when subquery exposed the field', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.relational_database_service | lookup [fetch dt.entity.relational_database_service | fieldsAdd rdsEngine], sourceField:id, lookupField:id | fields engine = lookup.rdsEngine',
      idx
    );
    assert.match(r.rewritten, /lookup\.`db\.system`/);
    assert.doesNotMatch(r.rewritten, /lookup\.rdsEngine/);
  });

  it('leaves field identifiers alone when fetch was not restructured', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(x) | fields awsAccountId, rdsEngine', idx);
    // No fetch dt.entity.X → no source type known → don't rename.
    assert.match(r.rewritten, /awsAccountId/);
    assert.match(r.rewritten, /rdsEngine/);
  });
});

describe('rewriteDql — extended prefix coverage', () => {
  it('rewrites ext:cloud.aws.<service>.<snake_case> keys', () => {
    const idx = buildIndex([
      {
        service: 'Lambda',
        classicMetricId: 'ext:cloud.aws.lambda.invocations_sum',
        newDtMetricKey: 'cloud.aws.lambda.Invocations.By.FunctionName',
        detectedRecipe: {
          classicAggregation: 'sum', newAggregation: 'sum', newAggregationMode: 'raw',
          scale: 1, verdict: 'exact-fit', pearsonR: 0.99, residualSmape: 0.01,
        } as any,
      },
    ]);
    const r = rewriteDql('timeseries sum(ext:cloud.aws.lambda.invocations_sum)', idx);
    assert.match(r.rewritten, /cloud\.aws\.lambda\.Invocations\.By\.FunctionName/);
    assert.doesNotMatch(r.rewritten, /ext:cloud\.aws/);
  });

  it('rewrites bare cloud.aws.<service>.<snake_case> classic keys', () => {
    const idx = buildIndex([
      {
        service: 'Lambda',
        classicMetricId: 'cloud.aws.lambda.concurrent_executions_sum',
        newDtMetricKey: 'cloud.aws.lambda.ConcurrentExecutions.By.FunctionName',
        detectedRecipe: {
          classicAggregation: 'sum', newAggregation: 'sum', newAggregationMode: 'raw',
          scale: 1, verdict: 'exact-fit', pearsonR: 0.99, residualSmape: 0.01,
        } as any,
      },
    ]);
    const r = rewriteDql('timeseries sum(cloud.aws.lambda.concurrent_executions_sum)', idx);
    assert.match(r.rewritten, /cloud\.aws\.lambda\.ConcurrentExecutions\.By\.FunctionName/);
  });

  it('leaves new-form cloud.aws.<Service>.<PascalCase>.By.<Dim> keys untouched', () => {
    const idx = buildIndex([]);
    const input = 'timeseries avg(cloud.aws.ec2.CPUUtilization.By.InstanceId)';
    const r = rewriteDql(input, idx);
    // New-form key is already correct — nothing to rewrite, no unknown-metric flag.
    assert.equal(r.rewritten, input);
    assert.ok(!r.warnings.some((w) => w.kind === 'unknown-metric'));
  });
});

describe('rewriteDql — relationship-bracket subquery scope', () => {
  it('leaves accessible_by[dt.entity.aws_credentials] alone when inside lookup [fetch dt.entity.custom_device …]', () => {
    const idx = buildIndex([]);
    const input =
      'timeseries avg(x), by:{dt.entity.custom_device}\n' +
      '| lookup [fetch dt.entity.custom_device\n' +
      '| fieldsAdd creds = accessible_by[dt.entity.aws_credentials][0]], sourceField:dt.entity.custom_device, lookupField:id';
    const r = rewriteDql(input, idx);
    // Bracket inside the lookup subquery should NOT have been rewritten
    // to `references[accessible_by.aws_account]` — the surrounding fetch is
    // dt.entity.custom_device (not-planned), so references[…] would error.
    assert.match(r.rewritten, /accessible_by\[dt\.entity\.aws_credentials\]/);
    assert.doesNotMatch(r.rewritten, /references\[accessible_by\.aws_account\]/);
    // …and a targeted warning explains why.
    assert.ok(
      r.warnings.some((w) => /not-planned-type.*subquery/i.test(w.text))
    );
  });

  it('still rewrites brackets that are NOT inside a non-smartscape lookup', () => {
    const idx = buildIndex([]);
    // EC2 instance → AWS_EC2_INSTANCE (smartscape). belongs_to inside its
    // OWN top-level fetch should be rewritten to references[…].
    const input =
      'fetch dt.entity.ec2_instance\n' +
      '| fieldsAdd zone = belongs_to[dt.entity.aws_availability_zone][0]';
    const r = rewriteDql(input, idx);
    assert.match(r.rewritten, /references\[runs_on\.aws_availability_zone\]|references\[belongs_to\.aws_availability_zone\]/);
  });

  it('leaves the whole query classic when a downstream step references a lookup-output prefix from a not-planned lookup', () => {
    // Reduced from AAP_JET_Dynamo_DB_Metrics dashboard tile (2026-05-14 compare:
    // 6/6 tiles errored with `FIELD_DOES_NOT_EXIST: device.references`). The
    // chain is: lookup over `custom_device` with prefix:"device." emits
    // classic relationship arrays as `device.accessible_by`; downstream
    // fieldsAdd reads `device.accessible_by[dt.entity.aws_credentials][0]`.
    // Pass 1.7's previous behavior translated that to `device.references[
    // accessible_by.aws_account]`, but `device.references` doesn't exist —
    // `references[…]` only works on entity records, not on prefixed lookup
    // output. Pass 2 also swaps the LHS `dt.entity.X` and inside-bracket
    // `dt.entity.X`, producing further invalid shapes downstream.
    //
    // The right behavior: when ANY `lookup [fetch dt.entity.<not-planned>]`
    // chain exists in the query, none of the rewriter passes can produce
    // valid DQL — leave the whole query classic and emit a clear warning.
    // Classic DQL still runs on the new platform.
    const idx = buildIndex([]);
    const input =
      'timeseries avg(x), by:{dt.entity.custom_device}\n' +
      '| lookup [fetch dt.entity.custom_device\n' +
      '| fieldsAdd dt.entity.aws_credentials = accessible_by[dt.entity.aws_credentials][0]], sourceField:dt.entity.custom_device, lookupField:id, prefix:"device."\n' +
      '| fieldsAdd dt.entity.aws_credentials = device.accessible_by[dt.entity.aws_credentials][0]\n' +
      '| lookup [fetch dt.entity.aws_credentials | fields name = entity.name, id], sourceField:dt.entity.aws_credentials, lookupField:id, prefix:"account."\n' +
      '| filter account.name == "STG-AirportOps"';
    const r = rewriteDql(input, idx);
    // None of the invalid shapes the old rewriter produced.
    assert.doesNotMatch(r.rewritten, /device\.references\[/);
    assert.doesNotMatch(r.rewritten, /\baccessible_by\[dt\.smartscape\./);
    assert.doesNotMatch(r.rewritten, /\bdt\.smartscape\.aws_account\s*=\s*device\./);
    // Whole query preserved verbatim — original DQL still runs on the new
    // platform, just without auto-translation.
    assert.equal(r.rewritten, input);
    assert.equal(r.transforms.length, 0);
    // One clear warning explaining why nothing was translated.
    assert.ok(
      r.warnings.some((w) => /not-planned-type.*subquery/i.test(w.text)),
      `expected a not-planned-type subquery warning; got: ${r.warnings.map((w) => w.text).join(' | ')}`
    );
  });
});

describe('rewriteDql — source-entity field migration (Pass 2.65)', () => {
  it('migrates dt.source_entity.type → dt.smartscape_source.type', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(x), by:{dt.source_entity.type}',
      idx
    );
    assert.match(r.rewritten, /by:\{dt\.smartscape_source\.type\}/);
    assert.doesNotMatch(r.rewritten, /dt\.source_entity\.type/);
  });

  it('migrates bare dt.source_entity → dt.smartscape_source.id', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(x), by:{grp = dt.source_entity, dt.source_entity.type}',
      idx
    );
    // Both forms migrate; the bare one becomes .id, the .type one becomes .type.
    assert.match(r.rewritten, /grp = dt\.smartscape_source\.id/);
    assert.match(r.rewritten, /dt\.smartscape_source\.type/);
    assert.doesNotMatch(r.rewritten, /dt\.source_entity/);
  });

  it('leaves queries without source-entity fields untouched', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(x), by:{aws.region}', idx);
    assert.doesNotMatch(r.rewritten, /smartscape_source/);
  });
});

describe('rewriteDql — credential-lookup-chain (Pass 0.5)', () => {
  // DynamoDB latency mapping so Pass 1 swaps the metric key (mapped-no-recipe).
  const dynamoLatencyEntry: MappingEntry = {
    classicMetricId: 'cloud.aws.dynamodb.successful_request_latency_by_operation',
    newDtMetricKey: 'cloud.aws.dynamodb.SuccessfulRequestLatency.By.Operation.TableName',
  } as MappingEntry;
  const dynamoIdx = () => buildIndex([dynamoLatencyEntry]);

  // The canonical DynamoDB bailout idiom — 97 of 106 corpus panels match this.
  const canonical =
    'timeseries avg(cloud.aws.dynamodb.successful_request_latency_by_operation), by:{dt.entity.custom_device}\n' +
    ' | lookup [fetch dt.entity.custom_device\n' +
    ' | fieldsAdd dt.entity.aws_credentials = accessible_by[dt.entity.aws_credentials][0]], sourceField:dt.entity.custom_device, lookupField:id, prefix:"device."\n' +
    ' | fieldsAdd dt.entity.aws_credentials = device.accessible_by[dt.entity.aws_credentials][0]\n' +
    ' | lookup [fetch dt.entity.aws_credentials | fields name = entity.name, id], sourceField:dt.entity.aws_credentials, lookupField:id, prefix:"account."\n' +
    ' | filter account.name == "DEV-CustomerTechnology"\n' +
    ' | filter like(device.entity.name, "%bym%")\n' +
    ' | summarize Latency = avg(arrayAvg(`avg(cloud.aws.dynamodb.successful_request_latency_by_operation)`))';

  it('converts the canonical chain instead of bailing out', () => {
    const idx = dynamoIdx();
    const r = rewriteDql(canonical, idx);
    // No bailout: the not-planned warning must NOT be present.
    assert.ok(
      !r.warnings.some((w) => /Leaving the entire query in classic form/.test(w.text)),
      'should not bail out'
    );
    // Both lookups rewritten to smartscapeNodes form.
    assert.match(r.rewritten, /lookup \[smartscapeNodes AWS_DYNAMODB_TABLE \| fields name, id, aws\.account\.id\]/);
    assert.match(r.rewritten, /lookup \[smartscapeNodes AWS_ACCOUNT \| fields name, aws\.account\.id\]/);
    assert.match(r.rewritten, /sourceField:device\.aws\.account\.id, lookupField:aws\.account\.id/);
    // custom_device dim swapped everywhere (by-clause + sourceField).
    assert.doesNotMatch(r.rewritten, /dt\.entity\.custom_device/);
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_dynamodb_table\}/);
    // device.entity.name → device.name
    assert.match(r.rewritten, /like\(device\.name, "%bym%"\)/);
    assert.doesNotMatch(r.rewritten, /device\.entity\.name/);
  });

  it('realigns the summarize backtick column ref to the swapped metric key', () => {
    const idx = dynamoIdx();
    const r = rewriteDql(canonical, idx);
    // The stale classic backtick ref must be gone; the new one present.
    assert.doesNotMatch(
      r.rewritten,
      /`avg\(cloud\.aws\.dynamodb\.successful_request_latency_by_operation\)`/
    );
    assert.match(
      r.rewritten,
      /arrayAvg\(`avg\(cloud\.aws\.dynamodb\.SuccessfulRequestLatency\.By\.Operation\.TableName\)`\)/
    );
  });

  it('emits the credential-collapse (multi-credential broadening) warning', () => {
    const idx = dynamoIdx();
    const r = rewriteDql(canonical, idx);
    assert.ok(
      r.warnings.some((w) => /multiple classic credentials/.test(w.text) && /BROADER/.test(w.text))
    );
  });

  it('leaves the chain (bails) when the metric service has no node-type mapping', () => {
    const idx = buildIndex([]);
    // cloud.aws.elb.* (classic ELBv1) has no new-connection equivalent per the
    // DAC entities reference — a stable "genuinely unmapped" example.
    const elb = canonical
      .replace(/dynamodb/g, 'elb')
      .replace(/successful_request_latency_by_operation/g, 'latency');
    const r = rewriteDql(elb, idx);
    // Not converted → still has the classic custom_device lookup → bails.
    assert.match(r.rewritten, /lookup \[fetch dt\.entity\.custom_device/);
    assert.ok(r.warnings.some((w) => /no Smartscape node type is mapped for it/.test(w.text)));
  });

  it('does not touch queries without the credential-lookup idiom', () => {
    const idx = buildIndex([]);
    const plain = 'timeseries avg(cloud.aws.ec2.cpu_usage), by:{dt.entity.ec2_instance}';
    const r = rewriteDql(plain, idx);
    assert.doesNotMatch(r.rewritten, /smartscapeNodes AWS_ACCOUNT/);
  });
});

describe('rewriteDql — by-clause non-carrier alignment', () => {
  it('warns (non-blocking) when a genuine non-carrier smartscape dim is used in by:{...}', () => {
    // AWS_APIGATEWAYV2_API is the one type we can't re-verify as a carrier
    // (no live data on the probe tenant), so it stays in the non-carrier set.
    const idx = buildIndex([
      {
        service: 'ApiGatewayV2',
        classicMetricId: 'dt.cloud.aws.apigatewayv2.count',
        newDtMetricKey: 'cloud.aws.apigatewayv2.Count.By.ApiId',
        detectedRecipe: {
          classicAggregation: 'avg', newAggregation: 'avg', newAggregationMode: 'raw',
          scale: 1, verdict: 'exact-fit', pearsonR: 0.99, residualSmape: 0.01,
        } as any,
      },
    ]);
    const input =
      'timeseries avg(dt.cloud.aws.apigatewayv2.count), by:{dt.smartscape.aws_apigatewayv2_api}';
    const r = rewriteDql(input, idx);
    const w = r.warnings.find((w) => /isn't carried/i.test(w.text));
    assert.ok(w, 'expected a non-carrier warning with concrete substitution');
    assert.equal(w!.kind, 'dim-not-carried', 'should use its own kind, not unmapped-entity-type');
    assert.ok(/dt\.smartscape\.aws_apigatewayv2_api/.test(w!.text));
    assert.ok(/ApiId/.test(w!.text), 'should suggest the CloudWatch dim from the .By.<Dim> suffix');
    // The DQL still runs (only the grouping degrades) — this is a verify-me
    // caveat, not a blocker, so it must NOT count against the conversion rate.
    assert.equal(isBlockingWarning('dim-not-carried'), false);
  });

  it('does NOT warn for ECS — re-verified as a carrier 2026-06-17 (was stale non-carrier)', () => {
    const idx = buildIndex([
      {
        service: 'ECS',
        classicMetricId: 'dt.cloud.aws.ecs.cpu.utilization',
        newDtMetricKey: 'cloud.aws.ecs.CPUUtilization.By.ClusterName.ServiceName',
        detectedRecipe: {
          classicAggregation: 'avg', newAggregation: 'avg', newAggregationMode: 'raw',
          scale: 1, verdict: 'exact-fit', pearsonR: 0.99, residualSmape: 0.01,
        } as any,
      },
    ]);
    const r = rewriteDql(
      'timeseries avg(dt.cloud.aws.ecs.cpu.utilization), by:{dt.smartscape.aws_ecs_cluster}',
      idx
    );
    assert.ok(
      !r.warnings.some((w) => /isn't carried/i.test(w.text)),
      'ECS now carries dt.smartscape.aws_ecs_cluster (287 distinct cluster buckets on nic55601)'
    );
  });

  it('does not warn for carrier smartscape dims (AWS_LAMBDA_FUNCTION)', () => {
    const idx = buildIndex([
      {
        service: 'Lambda',
        classicMetricId: 'dt.cloud.aws.lambda.invocations',
        newDtMetricKey: 'cloud.aws.lambda.Invocations.By.FunctionName',
        detectedRecipe: {
          classicAggregation: 'sum', newAggregation: 'sum', newAggregationMode: 'raw',
          scale: 1, verdict: 'exact-fit', pearsonR: 0.99, residualSmape: 0.01,
        } as any,
      },
    ]);
    const r = rewriteDql(
      'timeseries sum(dt.cloud.aws.lambda.invocations), by:{dt.entity.aws_lambda_function}',
      idx
    );
    assert.ok(
      !r.warnings.some((w) => /isn't carried/i.test(w.text)),
      'should not warn — AWS_LAMBDA_FUNCTION IS a carrier'
    );
  });
});

describe('rewriteDql — DAC fallback for keys missing from recipe mapping', () => {
  it('resolves an unmapped classic key via DAC and emits a metric-key swap warning', () => {
    const baseIdx = buildIndex([]);
    // Manually inject a DAC index so we don't depend on the JSON file path
    // (kept tiny for the test).
    const dac = new Map();
    const dacEntry = {
      cloudwatchNamespace: 'AWS/Lambda',
      cloudwatchMetricName: 'Invocations',
      cloudwatchDimensions: ['FunctionName'],
      secondGenMetricKey: 'ext:cloud.aws.lambda.invocationsSum',
      dacRecommendedMetricKey: 'cloud.aws.lambda.Invocations.By.FunctionName',
      dacAutodiscoveredMetricKey: 'cloud.aws.lambda.Invocations.By.FunctionName',
      builtInMetricKey: 'not-matched',
      endOfLife: false,
    };
    dac.set('ext:cloud.aws.lambda.invocationsSum', dacEntry);
    dac.set('cloud.aws.lambda.invocations_sum', dacEntry);
    const idx = { ...baseIdx, dac: { byClassicKey: dac, statisticByLiveBase: new Map() } };

    const r = rewriteDql('timeseries sum(cloud.aws.lambda.invocations_sum)', idx);
    assert.match(r.rewritten, /cloud\.aws\.lambda\.Invocations\.By\.FunctionName/);
    // DAC results are exposed as `mapped-no-recipe` warnings — we still want
    // the user to know aggregation/scale was NOT verified by our recipe path.
    assert.ok(r.warnings.some((w) => w.kind === 'mapped-no-recipe'));
  });

  it('emits an end-of-life-service warning when the DAC entry is EOL', () => {
    const baseIdx = buildIndex([]);
    const dac = new Map();
    dac.set('ext:cloud.aws.opsworks.cpuIdleSum', {
      cloudwatchNamespace: 'AWS/OpsWorks',
      cloudwatchMetricName: 'cpu_idle',
      cloudwatchDimensions: ['StackId'],
      secondGenMetricKey: 'ext:cloud.aws.opsworks.cpuIdleSum',
      dacRecommendedMetricKey: 'not-matched',
      dacAutodiscoveredMetricKey: 'cloud.aws.opsworks.CpuIdle.By.StackId',
      builtInMetricKey: 'not-matched',
      endOfLife: true,
    });
    const idx = { ...baseIdx, dac: { byClassicKey: dac, statisticByLiveBase: new Map() } };

    const r = rewriteDql('timeseries sum(ext:cloud.aws.opsworks.cpuIdleSum)', idx);
    // Pre-baked slug lookup already covers OpsWorks; either way an EOL warning fires.
    assert.ok(r.warnings.some((w) => w.kind === 'end-of-life-service'));
  });

  // The DAC encodes each new metric's CloudWatch statistic in secondGenMetricKey
  // (e.g. `…invocationsSum` → Sum). An additive Sum counter aggregated with avg()
  // is auto-corrected to sum(); a gauge the DAC also labels Sum (concurrency,
  // provisioned capacity, host counts) is left as-is and warned.
  function sumMetricIdx(classicKey: string, liveKey: string) {
    const dac = new Map();
    const dacEntry = {
      cloudwatchNamespace: 'AWS/Lambda', cloudwatchMetricName: 'X',
      cloudwatchDimensions: ['FunctionName'],
      secondGenMetricKey: 'ext:placeholderSum',
      dacRecommendedMetricKey: liveKey,
      dacAutodiscoveredMetricKey: liveKey,
      builtInMetricKey: 'not-matched', endOfLife: false,
    };
    dac.set(classicKey, dacEntry);
    const base = liveKey.replace(/\.By\..*$/, '').toLowerCase();
    const statisticByLiveBase = new Map([[base, 'Sum']]);
    return { ...buildIndex([]), dac: { byClassicKey: dac, statisticByLiveBase } };
  }
  const INV = ['dt.cloud.aws.lambda.invocations', 'cloud.aws.lambda.Invocations.By.FunctionName'] as const;

  it('auto-corrects avg()→sum() for an additive Sum counter (Lambda Invocations)', () => {
    const r = rewriteDql('timeseries avg(dt.cloud.aws.lambda.invocations)', sumMetricIdx(...INV));
    assert.match(r.rewritten, /sum\(`cloud\.aws\.lambda\.Invocations\.By\.FunctionName`\)/);
    assert.ok(r.transforms.some((t) => t.kind === 'aggregation-corrected'), 'expected an aggregation-corrected transform');
    assert.ok(!r.warnings.some((x) => x.kind === 'aggregation-mismatch'), 'flipped — should not also warn');
  });

  it('realigns a downstream column ref when the aggregation is auto-corrected', () => {
    const r = rewriteDql(
      'timeseries avg(dt.cloud.aws.lambda.invocations) | fields `avg(dt.cloud.aws.lambda.invocations)`',
      sumMetricIdx(...INV)
    );
    assert.ok(!/avg\(dt\.cloud\.aws\.lambda\.invocations\)/.test(r.rewritten), 'stale avg(classic) ref should be realigned');
    assert.match(r.rewritten, /sum\(cloud\.aws\.lambda\.Invocations\.By\.FunctionName\)/);
  });

  it('does NOT auto-correct or warn when the metric is already summed', () => {
    const r = rewriteDql('timeseries sum(dt.cloud.aws.lambda.invocations)', sumMetricIdx(...INV));
    assert.ok(!r.warnings.some((x) => x.kind === 'aggregation-mismatch'));
    assert.ok(!r.transforms.some((t) => t.kind === 'aggregation-corrected'));
  });

  it('keeps avg() when the classic key itself names the average', () => {
    // kinesis GetRecords.Success: classic …_average = new avg() on 150 of 151 Lower streams.
    const idx = sumMetricIdx('cloud.aws.kinesis_data_streams.get_records_success_average', 'cloud.aws.kinesis.GetRecords.Success.By.StreamName');
    const r = rewriteDql('timeseries avg(cloud.aws.kinesis_data_streams.get_records_success_average)', idx);
    assert.match(r.rewritten, /avg\(`cloud\.aws\.kinesis\.GetRecords\.Success\.By\.StreamName`\)/);
    assert.ok(!r.transforms.some((t) => t.kind === 'aggregation-corrected'));
  });

  it('warns (no flip) for a gauge-like Sum metric (ConcurrentExecutions)', () => {
    const idx = sumMetricIdx('dt.cloud.aws.lambda.conc_executions', 'cloud.aws.lambda.ConcurrentExecutions.By.FunctionName');
    const r = rewriteDql('timeseries avg(dt.cloud.aws.lambda.conc_executions)', idx);
    assert.ok(r.warnings.some((x) => x.kind === 'aggregation-mismatch'), 'gauge-like Sum metric should warn, not flip');
    assert.equal(isBlockingWarning('aggregation-mismatch'), false);
    assert.match(r.rewritten, /avg\(`cloud\.aws\.lambda\.ConcurrentExecutions\.By\.FunctionName`\)/);
    assert.ok(!r.transforms.some((t) => t.kind === 'aggregation-corrected'));
  });

  it('does NOT warn aggregation-mismatch for a non-Sum (Average) statistic', () => {
    const dac = new Map();
    const dacEntry = {
      cloudwatchNamespace: 'AWS/EC2', cloudwatchMetricName: 'CPUUtilization',
      cloudwatchDimensions: ['InstanceId'],
      secondGenMetricKey: 'ext:cloud.aws.ec2.cpuUtilizationAverage',
      dacRecommendedMetricKey: 'cloud.aws.ec2.CPUUtilization.By.InstanceId',
      dacAutodiscoveredMetricKey: 'cloud.aws.ec2.CPUUtilization.By.InstanceId',
      builtInMetricKey: 'not-matched', endOfLife: false,
    };
    dac.set('dt.cloud.aws.ec2.cpu.usage', dacEntry);
    const statisticByLiveBase = new Map([['cloud.aws.ec2.cpuutilization', 'Average']]);
    const idx = { ...buildIndex([]), dac: { byClassicKey: dac, statisticByLiveBase } };
    const r = rewriteDql('timeseries avg(dt.cloud.aws.ec2.cpu.usage)', idx);
    assert.ok(!r.warnings.some((x) => x.kind === 'aggregation-mismatch'));
  });
});

describe('rewriteDql — extra-mappings (manual + per-key) fallback', () => {
  it('resolves an abbreviated manual mapping (cloud.aws.alb.bytes) and applies the metric-key swap', () => {
    const baseIdx = buildIndex([]);
    const manualEntry = {
      classicKey: 'cloud.aws.alb.bytes',
      newKey: 'cloud.aws.applicationelb.ProcessedBytes.By.LoadBalancer',
      availability: 'autodiscovered' as const,
      source: 'manual' as const,
    };
    const idx = {
      ...baseIdx,
      extra: {
        byKey: new Map([['cloud.aws.alb.bytes', manualEntry]]),
        byLowerKey: new Map([['cloud.aws.alb.bytes', manualEntry]]),
      },
    };
    const r = rewriteDql('timeseries avg(cloud.aws.alb.bytes)', idx);
    assert.match(r.rewritten, /cloud\.aws\.applicationelb\.ProcessedBytes\.By\.LoadBalancer/);
    const note = r.warnings.find((w) => w.kind === 'mapped-no-recipe');
    assert.ok(note);
    assert.match(note!.text, /manual-metric-mappings/);
  });

  it('resolves a per-key lookup with case-insensitive match (CamelCase v2 key vs lowercased per-key store)', () => {
    const baseIdx = buildIndex([]);
    const perKeyEntry = {
      classicKey: 'ext:cloud.aws.lambda.invocationssum',
      newKey: 'cloud.aws.lambda.Invocations.By.FunctionName',
      availability: 'recommended' as const,
      source: 'per-key' as const,
    };
    const idx = {
      ...baseIdx,
      extra: {
        // Only the lowercased index has the key — exact-match miss simulates
        // a dashboard that preserved CamelCase from the v2 API era.
        byKey: new Map(),
        byLowerKey: new Map([['ext:cloud.aws.lambda.invocationssum', perKeyEntry]]),
      },
    };
    const r = rewriteDql('timeseries sum(ext:cloud.aws.lambda.InvocationsSum)', idx);
    assert.match(r.rewritten, /cloud\.aws\.lambda\.Invocations\.By\.FunctionName/);
    const note = r.warnings.find((w) => w.kind === 'mapped-no-recipe');
    assert.ok(note);
    assert.match(note!.text, /per-key-mappings/);
  });

  it('prefers the recipe table over extra-mappings when both have the key', () => {
    const idx = buildIndex([cpuEntry]);
    // Add an extra-mapping entry for the same key — recipe should still win.
    const extra = {
      byKey: new Map([
        [
          'builtin:cloud.aws.ec2.cpu.usage',
          {
            classicKey: 'builtin:cloud.aws.ec2.cpu.usage',
            newKey: 'cloud.aws.SHOULD_NOT_USE_THIS.By.Whatever',
            availability: 'recommended' as const,
            source: 'manual' as const,
          },
        ],
      ]),
      byLowerKey: new Map(),
    };
    const r = rewriteDql('timeseries avg(builtin:cloud.aws.ec2.cpu.usage)', { ...idx, extra });
    // Recipe target wins; extra-mapping ignored.
    assert.match(r.rewritten, /cloud\.aws\.ec2\.CPUUtilization\.By\.InstanceId/);
    assert.doesNotMatch(r.rewritten, /SHOULD_NOT_USE_THIS/);
  });
});

describe('rewriteDql — EOL service warnings', () => {
  it('emits an end-of-life-service warning when the metric maps to a retiring service', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(dt.cloud.aws.opsworks.stacks)', idx);
    const eol = r.warnings.find((w) => w.kind === 'end-of-life-service');
    assert.ok(eol, 'expected an EOL warning');
    assert.match(eol!.text, /OpsWorks/);
    assert.match(eol!.text, /2024-05-26/);
  });

  it('does not emit EOL warnings for healthy services', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(dt.cloud.aws.ec2.cpu.usage)', idx);
    assert.ok(!r.warnings.some((w) => w.kind === 'end-of-life-service'));
  });
});

describe('rewriteDql — additional custom_device sub-types', () => {
  it('rewrites fetch custom_device + entity.type == "cloud:aws:s3" to smartscapeNodes AWS_S3_BUCKET', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.custom_device | filter entity.type == "cloud:aws:s3"',
      idx
    );
    assert.match(r.rewritten, /smartscapeNodes AWS_S3_BUCKET/);
    assert.doesNotMatch(r.rewritten, /custom_device/);
  });

  it('rewrites cloud:aws:eks:cluster to AWS_EKS_CLUSTER', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.custom_device | filter entity.type == "cloud:aws:eks:cluster"',
      idx
    );
    assert.match(r.rewritten, /smartscapeNodes AWS_EKS_CLUSTER/);
  });

  it('rewrites cloud:aws:aurora to AWS_RDS_DBCLUSTER', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.entity.custom_device | filter entity.type == "cloud:aws:aurora"',
      idx
    );
    assert.match(r.rewritten, /smartscapeNodes AWS_RDS_DBCLUSTER/);
  });

  it('flags elastic_load_balancer as not-planned (Classic ELB has no new equivalent)', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fetch dt.entity.elastic_load_balancer | fields id', idx);
    assert.match(r.rewritten, /fetch dt\.entity\.elastic_load_balancer/);
    assert.ok(
      r.warnings.some((w) => /no Smartscape replacement/i.test(w.text) || /not in the new connection/i.test(w.text))
    );
  });

  it('disambiguates by:{dt.entity.custom_device} via the metric service (no entity.type filter)', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(cloud.aws.lambda.invocations_sum), by:{dt.entity.custom_device}',
      idx
    );
    // entity wall cleared: custom_device → the typed Smartscape dim
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_lambda_function\}/);
    assert.doesNotMatch(r.rewritten, /dt\.entity\.custom_device/);
    assert.ok(!r.warnings.some((w) => w.kind === 'unmapped-entity-type'));
    // single-node, high-confidence → no verify-me warning, so the panel can go clean
    assert.ok(!r.warnings.some((w) => w.kind === 'custom-device-disambiguated'));
    assert.ok(r.transforms.some((t) => /custom_device disambiguated/.test(t.detail ?? '')));
  });

  it('warns and defaults to the populated grain for a multi-node service (rds)', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(cloud.aws.rds.cpu_utilization), by:{dt.entity.custom_device}',
      idx
    );
    assert.match(r.rewritten, /dt\.smartscape\.aws_rds_dbinstance/);
    const w = r.warnings.find((x) => x.kind === 'custom-device-disambiguated');
    assert.ok(w && /multiple node types/.test(w.text));
  });

  it('flags the remaining credential/account traversal after disambiguating', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries avg(cloud.aws.lambda.invocations_sum), by:{dt.entity.custom_device}\n' +
        '| fieldsAdd cred = entityAttr(dt.entity.custom_device, "accessible_by")[dt.entity.aws_credentials][0]',
      idx
    );
    assert.match(r.rewritten, /dt\.smartscape\.aws_lambda_function/);
    const w = r.warnings.find((x) => x.kind === 'custom-device-disambiguated');
    assert.ok(w && /credential\/account relationship/.test(w.text));
  });

  it('leaves custom_device untouched (not-planned) when the service is unresolvable', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fetch dt.entity.custom_device | fields id, entity.name', idx);
    assert.match(r.rewritten, /dt\.entity\.custom_device/);
    assert.ok(r.warnings.some((w) => w.kind === 'entity-not-planned'));
    assert.ok(!r.warnings.some((w) => isBlockingWarning(w.kind)), 'must not block the asset');
  });
});

describe('rewriteDql — metric-key rewrite resilience', () => {
  it('realigns backtick column references to the swapped timeseries output column', () => {
    const idx = buildIndex([cpuEntry]);
    const input =
      'timeseries avg(builtin:cloud.aws.ec2.cpu.usage)\n' +
      '| fieldsAdd ratio = `avg(builtin:cloud.aws.ec2.cpu.usage)` * 2';
    const r = rewriteDql(input, idx);
    // The agg-call form gets rewritten.
    assert.match(r.rewritten, /avg\(`cloud\.aws\.ec2\.CPUUtilization\.By\.InstanceId`\)/);
    // The backtick column ref is REALIGNED to the new column name (no inner
    // backticks → no nesting), so the query stays valid.
    assert.match(r.rewritten, /`avg\(cloud\.aws\.ec2\.CPUUtilization\.By\.InstanceId\)`/);
    assert.doesNotMatch(r.rewritten, /`avg\(`/); // no nested backticks
    assert.doesNotMatch(r.rewritten, /`avg\(builtin:cloud\.aws\.ec2\.cpu\.usage\)`/); // stale ref gone
    // The realignment is recorded as a transform; the stale-ref warning is no
    // longer emitted because the ref was fixed in place.
    assert.ok(
      r.transforms.some((t) => /realigned/.test(t.detail ?? ''))
    );
    assert.ok(
      !r.warnings.some((w) => /column reference/i.test(w.text) && /will\s+return null/i.test(w.text))
    );
  });

  it('preserves count() instead of swapping to recipe newAggregation', () => {
    const idx = buildIndex([cpuEntry]);
    const r = rewriteDql('timeseries count(builtin:cloud.aws.ec2.cpu.usage)', idx);
    // count() stays count(), not avg() — even though cpuEntry's newAgg is avg.
    assert.match(r.rewritten, /count\(`cloud\.aws\.ec2\.CPUUtilization\.By\.InstanceId`\)/);
    assert.doesNotMatch(r.rewritten, /avg\(`cloud\.aws\.ec2/);
  });
});

describe('rewriteDql — end-to-end', () => {
  it('translates classicEntitySelector inside in(dim, ...) into a Smartscape filter', () => {
    const idx = buildIndex([cpuEntry]);
    const input =
      'timeseries cpu = avg(builtin:cloud.aws.ec2.cpu.usage), ' +
      'filter:{ in(dt.entity.ec2_instance, classicEntitySelector("type(ec2_instance),tag([AWS]env:prod)")) }, ' +
      'by:{ dt.entity.ec2_instance }';
    const r = rewriteDql(input, idx);

    // Metric key swapped.
    assert.match(r.rewritten, /cloud\.aws\.ec2\.CPUUtilization\.By\.InstanceId/);
    // by-dim swapped.
    assert.match(r.rewritten, /by:\{ dt\.smartscape\.aws_ec2_instance \}/);
    // classicEntitySelector replaced by tag filter.
    assert.doesNotMatch(r.rewritten, /classicEntitySelector/);
    assert.match(
      r.rewritten,
      /getNodeField\(dt\.smartscape\.aws_ec2_instance, "tags:aws"\)\[env\] == "prod"/
    );

    // Transform recorded.
    const cs = r.transforms.find((t) => t.kind === 'classic-selector');
    assert.ok(cs);
  });

  it('falls back to flagging when selector contains untranslatable predicates', () => {
    const idx = buildIndex([cpuEntry]);
    const input =
      'timeseries avg(builtin:cloud.aws.ec2.cpu.usage), ' +
      'filter:{ in(dt.entity.ec2_instance, classicEntitySelector("entityId(\\"EC2_INSTANCE-ABC\\")")) }, ' +
      'by:{ dt.entity.ec2_instance }';
    const r = rewriteDql(input, idx);

    // entityId is non-translatable → no clause emitted → original kept and flagged.
    assert.match(r.rewritten, /classicEntitySelector/);
    assert.ok(r.warnings.some((w) => w.kind === 'classic-entity-selector'));
  });

  it('handles classicEntitySelector against an already-rewritten dt.smartscape dim', () => {
    const idx = buildIndex([cpuEntry]);
    const input =
      'filter:{ in(dt.smartscape.aws_ec2_instance, classicEntitySelector("awsRegion(\\"us-east-1\\")")) }';
    const r = rewriteDql(input, idx);
    assert.match(
      r.rewritten,
      /getNodeField\(dt\.smartscape\.aws_ec2_instance, "aws\.region"\) == "us-east-1"/
    );
  });
});

describe('rewriteDql — AWS tag value-extraction idiom (Pass 2.5 tags + 2.55)', () => {
  it('maps entityAttr(x, "tags") to the provider-namespaced getNodeField(x, "tags:aws")', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'fetch dt.smartscape.aws_lambda_function | fieldsAdd t = entityAttr(dt.smartscape.aws_lambda_function, "tags")',
      idx
    );
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_lambda_function, "tags:aws"\)/);
    assert.doesNotMatch(r.rewritten, /entityAttr/);
  });

  it('collapses the splitString(toString(tags), "[AWS]Key:") idiom to a record read tags[Key]', () => {
    const idx = buildIndex([]);
    const input = 'fieldsAdd appci = splitString(splitString(toString(tags), "[AWS]ApplicationCI:")[1], "\\"")[0]';
    const r = rewriteDql(input, idx);
    assert.match(r.rewritten, /appci = tags\[ApplicationCI\]/);
    assert.doesNotMatch(r.rewritten, /splitString/);
  });

  it('end-to-end: a custom_device tag-extraction panel becomes node + tags:aws record reads', () => {
    const idx = buildIndex([]);
    const input =
      'timeseries avg(cloud.aws.lambda.invocations_sum), by:{dt.entity.custom_device}\n' +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
      '| fieldsAdd appci = splitString(splitString(toString(tags), "[AWS]ApplicationCI:")[1], "\\"")[0]\n' +
      '| fieldsAdd subci = splitString(splitString(toString(tags), "[AWS]subapplicationci:")[1], "\\"")[0]';
    const r = rewriteDql(input, idx);
    // entity disambiguated, tags record sourced from tags:aws, values read by key
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_lambda_function\}/);
    assert.match(r.rewritten, /tags = getNodeField\(dt\.smartscape\.aws_lambda_function, "tags:aws"\)/);
    assert.match(r.rewritten, /appci = tags\[ApplicationCI\]/);
    assert.match(r.rewritten, /subci = tags\[subapplicationci\]/);
    assert.doesNotMatch(r.rewritten, /splitString|entityAttr|toString\(tags\)/);
  });
});

describe('rewriteDql — tag value-extraction idiom variants (Pass 2.55)', () => {
  it('leaves a bare "<Key>:" delimiter alone when the tag source is not AWS', () => {
    // Classic `tags` on a service/span/host is a STRING ARRAY and this split is
    // the correct way to read it — only the AWS side became a tags:aws RECORD.
    // Rewriting the non-AWS form broke reviewer tiles (EHL Offer Engine: "no
    // need to modify the tags query for spans, it broke the data").
    const idx = buildIndex([]);
    const input = 'fieldsAdd loc = splitString(splitString(toString(tags), "location:")[1], "\\"")[0]';
    const r = rewriteDql(input, idx);
    assert.equal(r.rewritten, input);
  });

  it('still collapses a bare "<Key>:" delimiter when the var IS an AWS node tag read', () => {
    const idx = buildIndex([]);
    const input =
      ['fieldsAdd tags = getNodeField(dt.smartscape.aws_ec2_instance, "tags:aws")',
       '| fieldsAdd loc = splitString(splitString(toString(tags), "location:")[1], "\\"")[0]'].join(String.fromCharCode(10));
      '| fieldsAdd loc = splitString(splitString(toString(tags), "location:")[1], "\\"")[0]';
    const r = rewriteDql(input, idx);
    assert.ok(r.rewritten.includes('loc = tags[location]'), r.rewritten);
  });

  it('handles an inline getNodeField(...) as the toString arg', () => {
    const idx = buildIndex([]);
    const input =
      'fieldsAdd reg = splitString(splitString(toString(getNodeField(dt.smartscape.aws_ec2_instance, "tags:aws")), "Region:")[1], "\\"")[0]';
    const r = rewriteDql(input, idx);
    assert.match(r.rewritten, /reg = getNodeField\(dt\.smartscape\.aws_ec2_instance, "tags:aws"\)\[Region\]/);
    assert.doesNotMatch(r.rewritten, /splitString/);
  });
});

describe('rewriteDql — credential→account-id lookup (Pass 0.7)', () => {
  const idiom =
    'fetch dt.entity.custom_device\n' +
    '| filter entity.type == "cloud:aws:eks:cluster"\n' +
    '| fieldsAdd  aws_credentials=accessible_by[dt.entity.aws_credentials][0],  instance.id =entity.name\n' +
    '| lookup [fetch dt.entity.aws_credentials | fieldsadd name = entity.name, id, awsAccountId ], sourceField:aws_credentials, lookupField:id, prefix:"aws.credentials." | fieldsRename aws.account_id =  aws.credentials.awsAccountId\n' +
    '| summarize  count=count(), by: aws.account_id';

  it('collapses the credential lookup to the resource aws.account.id field', () => {
    const r = rewriteDql(idiom, buildIndex([]));
    assert.doesNotMatch(r.rewritten, /accessible_by\[/, 'accessible_by traversal removed');
    assert.doesNotMatch(r.rewritten, /dt\.entity\.aws_credentials/, 'aws_credentials fetch/ref removed');
    assert.doesNotMatch(r.rewritten, /aws\.credentials\.awsAccountId/, 'prefixed cred field rewired');
    assert.match(r.rewritten, /aws\.account\.id/);
    assert.ok(r.warnings.some((w) => w.kind === 'credential-collapsed'));
    // The credential traversal is no longer a blocker.
    assert.ok(!r.warnings.some((w) => w.kind === 'entity-relationship-traversal'));
    assert.ok(!isBlockingWarning('credential-collapsed'));
  });

  it('does NOT half-rewrite when the lookup prefix carries more than awsAccountId', () => {
    // aws.credentials.name is also consumed downstream → unsafe to collapse;
    // the result-guard must leave the query intact (no partial rewrite).
    const variant = idiom.replace('by: aws.account_id', 'by: {aws.account_id}\n| fields aws.account_id, aws.credentials.name');
    const r = rewriteDql(variant, buildIndex([]));
    // The result-guard must prevent Pass 0.7's collapse (its distinctive warning
    // is absent); the credential traversal stays for the generic handling.
    assert.ok(!r.warnings.some((w) => /credential→account-id lookup/.test(w.text)), 'Pass 0.7 must not collapse an unsafe variant');
  });
});

describe('rewriteDql — metric-less custom_device list idiom (Pass 0.8)', () => {
  it('rewrites a collectArray(id) variable to smartscapeNodes "AWS*" + native fields', () => {
    const r = rewriteDql(
      'fetch dt.entity.custom_device\n| filter matchesValue(tags, concat("[AWS]ApplicationCI:", $appci)) and matchesValue(tags, concat("[AWS]env:", $env))\n| filter in(customProperties[REGION_NAME], $region)\n| summarize custom_device_ids = collectArray(id)',
      buildIndex([])
    );
    assert.match(r.rewritten, /smartscapeNodes "AWS\*"/);
    assert.match(r.rewritten, /in\(`tags:aws`\[ApplicationCI\], array\(\$appci\)\)/);
    assert.match(r.rewritten, /in\(`tags:aws`\[env\], array\(\$env\)\)/);
    assert.match(r.rewritten, /in\(aws\.region, \$region\)/);
    assert.match(r.rewritten, /summarize custom_device_ids = collectArray\(id\)/);
    assert.doesNotMatch(r.rewritten, /dt\.entity\.custom_device|customProperties/);
  });

  it('rewrites the region-picker variant (fields region)', () => {
    const r = rewriteDql(
      'fetch dt.entity.custom_device\n| filter in(tags, concat("[AWS]ApplicationCI:", $appci))\n| fieldsAdd region = customProperties[REGION_NAME]\n| dedup region | fields region',
      buildIndex([])
    );
    assert.match(r.rewritten, /smartscapeNodes "AWS\*"/);
    assert.match(r.rewritten, /fieldsAdd region = aws\.region/);
    assert.match(r.rewritten, /dedup region \| fields region/);
  });

  it('does NOT touch a custom_device query that has a metric (handled by other passes)', () => {
    const r = rewriteDql('timeseries avg(cloud.aws.lambda.duration), by:{dt.entity.custom_device}', buildIndex([]));
    assert.doesNotMatch(r.rewritten, /smartscapeNodes "AWS\*"/);
  });

  it('does NOT touch a non-AWS custom_device list (no [AWS]/customProperties markers)', () => {
    const r = rewriteDql('fetch dt.entity.custom_device\n| filter something == "x"\n| summarize ids = collectArray(id)', buildIndex([]));
    assert.match(r.rewritten, /fetch dt\.entity\.custom_device/);
  });
});

describe('rewriteDql — credential/account fieldsAdd idiom (Pass 0.6)', () => {
  it('resolves the account name via the native aws.account.name dimension (no lookups)', () => {
    const idx = buildIndex([]);
    const input =
      'timeseries avg(cloud.aws.lambda.invocations_sum), by:{dt.entity.custom_device}\n' +
      '| fieldsAdd dt.entity.aws_credentials = entityAttr(dt.entity.custom_device, "accessible_by")[dt.entity.aws_credentials][0]\n' +
      '| fieldsAdd awsAccount = lower(entityName(dt.entity.aws_credentials))';
    const r = rewriteDql(input, idx);
    assert.doesNotMatch(r.rewritten, /accessible_by/);
    assert.doesNotMatch(r.rewritten, /entityName\(/);
    assert.doesNotMatch(r.rewritten, /lookup \[/); // native dim — no lookups
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_lambda_function, aws\.account\.name\}/);
    assert.match(r.rewritten, /fieldsAdd awsAccount = lower\(aws\.account\.name\)/);
    // Still surfaces the credential-vs-account breadth caveat.
    assert.ok(r.warnings.some((w) => /BROADER than the classic single-credential/.test(w.text)));
  });

  it('preserves a non-lower account assignment (native dim)', () => {
    const idx = buildIndex([]);
    const input =
      'timeseries avg(cloud.aws.dynamodb.x), by:{dt.entity.custom_device}\n' +
      '| fieldsAdd dt.entity.aws_credentials = entityAttr(dt.entity.custom_device, "accessible_by")[dt.entity.aws_credentials][0]\n' +
      '| fieldsAdd acct = entityName(dt.entity.aws_credentials)';
    const r = rewriteDql(input, idx);
    assert.match(r.rewritten, /fieldsAdd acct = aws\.account\.name/);
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_dynamodb_table, aws\.account\.name\}/);
  });

  it('falls back to the AWS_ACCOUNT join when the by-clause has no resource to split on', () => {
    const idx = buildIndex([]);
    // by-clause groups only the source id (no custom_device) → can't inject the dim.
    const input =
      'timeseries avg(cloud.aws.lambda.invocations_sum), by:{dt.source_entity}\n' +
      '| fieldsAdd dt.entity.aws_credentials = entityAttr(dt.entity.custom_device, "accessible_by")[dt.entity.aws_credentials][0]\n' +
      '| fieldsAdd awsAccount = lower(entityName(dt.entity.aws_credentials))';
    const r = rewriteDql(input, idx);
    assert.match(r.rewritten, /lookup \[smartscapeNodes AWS_ACCOUNT \| fields name, aws\.account\.id\]/);
    assert.match(r.rewritten, /fieldsAdd awsAccount = lower\(account\.name\)/);
  });
});

describe('rewriteDql — AWS Metric Streams keys (migration-blocked)', () => {
  it('flags a camelCase multi-dim Metric Streams key distinctly from unknown-metric', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(cloud.aws.kafka.cpuUserByAccountIdBrokerIDClusterNameRegion)', idx);
    const w = r.warnings.find((x) => x.kind === 'metric-streams-blocked');
    assert.ok(w, 'expected a metric-streams-blocked warning');
    assert.match(w!.text, /Metric Streams/);
    assert.ok(!r.warnings.some((x) => x.kind === 'unknown-metric'));
    assert.match(r.rewritten, /cloud\.aws\.kafka\.cpuUserByAccountIdBrokerIDClusterNameRegion/); // left unchanged
  });

  it('does NOT flag a classic snake_case unknown key as Metric Streams', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('timeseries avg(cloud.aws.foo.some_unmapped_metric_sum)', idx);
    assert.ok(r.warnings.some((x) => x.kind === 'unknown-metric'));
    assert.ok(!r.warnings.some((x) => x.kind === 'metric-streams-blocked'));
  });
});

describe('isBlockingWarning classification', () => {
  it('marks no-equivalent / manual-required kinds as blocking', () => {
    for (const k of ['unmapped-entity-type','unknown-metric','metric-streams-blocked','composite-formula-needed','classic-entity-selector','entity-relationship-traversal','classic-id-literal'] as const) {
      assert.equal(isBlockingWarning(k), true, k);
    }
  });
  it('marks verify-me caveats on converted output as non-blocking', () => {
    for (const k of ['mapped-no-recipe','recipe-aggregation-mismatch','verdict-not-exact','dim-variant-override','custom-device-disambiguated','credential-collapsed','end-of-life-service'] as const) {
      assert.equal(isBlockingWarning(k), false, k);
    }
  });
});

describe('reviewer-reported regressions (UA migration team)', () => {
  it('preserves percentile() when the call carries positional parameters', () => {
    // EZE EKS Overview / EA EKS: "converting percentile() timeseries to avg()
    // but keeping the percentile parameters, breaking the query".
    const idx = buildIndex([netRxEntry]); // recipe maps avg -> sum
    const r = rewriteDql('timeseries p = percentile(builtin:cloud.aws.ec2.net.rx, 95)', idx);
    assert.ok(r.rewritten.includes('percentile('), 'aggregation must stay percentile');
    assert.ok(r.rewritten.includes(', 95)'), 'positional parameter must survive');
    assert.ok(!r.rewritten.includes('avg('), 'must not swap to avg with positional args');
  });

  it('still swaps the aggregation when the trailing args are a named filter:{}', () => {
    const idx = buildIndex([netRxEntry]);
    const r = rewriteDql('timeseries v = avg(builtin:cloud.aws.ec2.net.rx, filter:{ x == 1 })', idx);
    assert.ok(r.rewritten.includes('sum('), 'named filter args compose with any aggregation');
  });

  it('does not shear function arguments in a fields clause (if() keeps its result branch)', () => {
    // EZE EKS Overview: "improperly changing an if() statement ... dropping the
    // result if true portion, breaking the function".
    const idx = buildIndex([]);
    const q = 'fetch dt.entity.ec2_instance | fields a = if(x == 1, "same"), b = if(y == 2, "same")';
    const r = rewriteDql(q, idx);
    assert.ok(r.rewritten.includes('b = if(y == 2, "same")'), r.rewritten);
  });

  it('does not shear function arguments in a by-clause', () => {
    const idx = buildIndex([cpuEntry]);
    const r = rewriteDql('timeseries v=avg(builtin:cloud.aws.ec2.cpu.usage), by:{ f=coalesce(a, "x"), g=coalesce(b, "x") }', idx);
    assert.ok(r.rewritten.includes('g=coalesce(b, "x")'), r.rewritten);
  });

  it('still dedupes genuinely duplicated bare columns', () => {
    const idx = buildIndex([]);
    const r = rewriteDql('fetch dt.entity.ec2_instance | fields dt.entity.ec2_instance, dt.entity.ec2_instance', idx);
    const m = r.rewritten.match(/dt[.]smartscape[.]aws_ec2_instance/g) ?? [];
    assert.equal(m.length, 1);
  });
});

describe('rewriteDql — classic custom-device GROUP is dropped from AWS queries', () => {
  it('removes it from a by-clause but keeps the real resource dims', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks), by:{dt.entity.custom_device_group, Region, Role}',
      idx
    );
    assert.ok(!r.rewritten.includes('custom_device_group'), r.rewritten);
    assert.ok(r.rewritten.includes('Region'));
    assert.ok(r.rewritten.includes('Role'));
  });

  it('drops a fieldsAdd whose only purpose was the group label', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks), by:{dt.entity.custom_device_group, Region}\n| fieldsAdd entityName(dt.entity.custom_device_group)',
      idx
    );
    assert.ok(!r.rewritten.includes('custom_device_group'), r.rewritten);
  });

  it('leaves NON-AWS queries that group by a custom-device group untouched', () => {
    const idx = buildIndex([]);
    const q = 'timeseries v=avg(my.custom.metric), by:{dt.entity.custom_device_group}';
    assert.equal(rewriteDql(q, idx).rewritten, q);
  });
});

describe('rewriteDql — by-clause dims the new key does not carry', () => {
  it('prunes a classic dim the new key lacks (reviewer edit on CPN RDS Aurora Deadlocks)', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries v=avg(`cloud.aws.rds.Deadlocks.By.DBClusterIdentifier`), by:{Region, DBClusterIdentifier, Role}',
      idx
    );
    assert.ok(r.rewritten.includes('DBClusterIdentifier'), r.rewritten);
    assert.ok(!/\bRole\b/.test(r.rewritten), 'Role is not a dim of this key');
    // The reviewer dropped Region here; since 2026-10-19 it is aliased to the
    // aws.region every series carries, which keeps the classic per-region grain
    // and stops later `filter … Region` from failing (CWE - DocDB ReplicaLag).
    assert.match(r.rewritten, /Region = aws\.region/);
    assert.ok(r.warnings.some((w) => w.kind === 'dim-not-carried'));
  });

  it('keeps the smartscape entity dim and aws.* dims, which are not metric dims', () => {
    const idx = buildIndex([]);
    const r = rewriteDql(
      'timeseries v=avg(`cloud.aws.rds.Deadlocks.By.DBClusterIdentifier`), by:{dt.smartscape.aws_rds_dbinstance, `aws.region`, DBClusterIdentifier}',
      idx
    );
    assert.ok(r.rewritten.includes('dt.smartscape.aws_rds_dbinstance'));
    assert.ok(r.rewritten.includes('aws.region'));
    assert.ok(r.rewritten.includes('DBClusterIdentifier'));
  });

  it('leaves a by-clause alone when every dim is carried', () => {
    const idx = buildIndex([]);
    const q = 'timeseries v=avg(`cloud.aws.rds.Deadlocks.By.DBClusterIdentifier.Role`), by:{DBClusterIdentifier, Role}';
    const r = rewriteDql(q, idx);
    assert.ok(r.rewritten.includes('by:{DBClusterIdentifier, Role}'), r.rewritten);
    assert.ok(!r.warnings.some((w) => w.kind === 'dim-not-carried'));
  });

  it('reads the dimensions from the live key, never from a key in a comment', () => {
    // sfz80352 FCZ ZScaler EC2 CPU (alert batch-17, 2026-12-15): a commented-out
    // classic query's converted key pruned AutoScalingGroupName from the live split,
    // and the lookup on it failed "no field AutoScalingGroupName" (original: 9 series).
    const q =
      'timeseries avg(cloud.aws.zscaler_cloudconnectors.smedge_cpu_utilization.By.AutoScalingGroupName), by:{ AutoScalingGroupName, aws.account.id}\n' +
      '| lookup [smartscapeNodes "AWS_AUTOSCALING_AUTOSCALINGGROUP"], lookupField: name, sourceField:AutoScalingGroupName\n' +
      '/*timeseries {CPU = avg(`cloud.aws.ec2.CPUUtilization.By.InstanceId`)}, by:{dt.smartscape.aws_ec2_instance}*/';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /by:\{ AutoScalingGroupName, aws\.account\.id\}/, r.rewritten);
    assert.ok(!r.warnings.some((w) => w.kind === 'dim-not-carried'));
  });
});

describe('rewriteDql — enriched tag reads become native metric dimensions', () => {
  const withTags = (entries: MappingEntry[] = []) => {
    const idx = buildIndex(entries) as any;
    idx.enrichedTags = new Set(['applicationci', 'env']);
    return idx as RecipeIndex;
  };

  it('swaps a case-mismatched tag read for the native dim inside the timeseries (the null-filter bug)', () => {
    // tags:aws[applicationci] returns null on this tenant — the resources are
    // tagged ApplicationCI — so the filter silently matched nothing.
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks, filter:{ getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci] == "dys" }), by:{dt.entity.custom_device}',
      withTags()
    );
    assert.ok(r.rewritten.includes('`aws.tags.applicationci` == "dys"'), r.rewritten);
    assert.ok(!r.rewritten.includes('"tags:aws")[applicationci]'));
  });

  it('after the timeseries keeps the node read, re-cased — the dim is not a column there', () => {
    // nic55601 2026-10-27: `by:{<node>} | filter `aws.tags.applicationci` == …`
    // fails "The field aws.tags.applicationci doesn't exist".
    const filter = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks), by:{dt.entity.custom_device}\n' +
        '| filter getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci] == "dys"',
      withTags()
    );
    assert.ok(filter.rewritten.includes('"tags:aws")[ApplicationCI] == "dys"'), filter.rewritten);
    assert.ok(!filter.rewritten.includes('`aws.tags.applicationci`'));
    const display = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks), by:{dt.entity.custom_device}\n' +
        '| fieldsAdd appci = getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci]',
      withTags()
    );
    assert.ok(display.rewritten.includes('appci = getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[ApplicationCI]'), display.rewritten);
  });

  it('after the timeseries uses the dim when the split carries it', () => {
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks), by:{dt.entity.custom_device, aws.tags.applicationci}\n' +
        '| filter getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci] == "dys"',
      withTags()
    );
    assert.ok(r.rewritten.includes('| filter `aws.tags.applicationci` == "dys"'), r.rewritten);
  });

  it('leaves a tag the tenant does NOT enrich as an entity lookup', () => {
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks), by:{dt.entity.custom_device}\n' +
        '| filter getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[CostCenter] == "x"',
      withTags()
    );
    assert.ok(r.rewritten.includes('"tags:aws")[CostCenter]'), 'no native dim exists for it');
  });

  it('leaves ENTITY queries alone — the dimension only exists on metric series', () => {
    const q = 'smartscapeNodes AWS_RDS_DBINSTANCE | filter getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci] == "dys"';
    assert.equal(rewriteDql(q, withTags()).rewritten, q);
  });

  it('does nothing when the tenant has not been probed for enriched tags', () => {
    const q = 'timeseries v=avg(cloud.aws.rds.deadlocks)\n| filter getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci] == "dys"';
    const r = rewriteDql(q, buildIndex([]));
    assert.ok(r.rewritten.includes('"tags:aws")[applicationci]'), 'must not guess which tags are enriched');
  });
});

describe('rewriteDql — classic AWS entity attributes', () => {
  it('maps awsInstanceId to the aws.resource.id node field', () => {
    const r = rewriteDql(
      'fetch dt.entity.ec2_instance | fields iid = entityAttr(dt.entity.ec2_instance, "awsInstanceId")',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('aws.resource.id'), r.rewritten);
    assert.ok(!r.rewritten.includes('awsInstanceId'));
  });

  it('warns (does not invent a lookup) for attributes that live only in aws.object', () => {
    // aws.object is sparse, so auto-generating a parse would silently drop every
    // resource whose blob is missing.
    const r = rewriteDql(
      'fetch dt.entity.ec2_instance | fields t = entityAttr(dt.entity.ec2_instance, "awsInstanceType")',
      buildIndex([])
    );
    const w = r.warnings.find((x) => x.match === 'awsInstanceType');
    assert.ok(w, 'must warn');
    assert.match(w.text, /aws\.object/);
    assert.match(w.text, /silently\s+drop/);
  });
});

describe('rewriteDql — enriched tag dims are AWS-metric only', () => {
  const withTags = () => {
    const idx = buildIndex([]) as any;
    idx.enrichedTags = new Set(['applicationci', 'env']);
    return idx as RecipeIndex;
  };

  it('does NOT substitute on a non-AWS (APM) metric — the dimension is null there', () => {
    // Tenant-verified: aws.tags.applicationci is null on dt.service.request.*.
    // Substituting would turn a working tag filter into one matching nothing.
    const q =
      'timeseries r = avg(dt.service.request.response_time, filter:{ getNodeField(dt.smartscape.service, "tags:aws")[applicationci] == "cuw" }), by:{dt.entity.service}';
    assert.equal(rewriteDql(q, withTags()).rewritten, q);
  });

  it('still substitutes on an AWS metric', () => {
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.rds.deadlocks, filter:{ getNodeField(dt.smartscape.aws_rds_dbinstance, "tags:aws")[applicationci] == "dys" }), by:{dt.entity.custom_device}',
      withTags()
    );
    assert.ok(r.rewritten.includes('`aws.tags.applicationci` == "dys"'), r.rewritten);
  });
});

describe('rewriteDql — classic field names inside getNodeField(dim, "…")', () => {
  it('renames in a timeseries query, where the fetch-scoped pass never runs', () => {
    const r = rewriteDql(
      'timeseries v=avg(cloud.aws.ec2.cpu.usage), by:{dt.entity.ec2_instance}\n' +
        '| fieldsAdd iid = entityAttr(dt.entity.ec2_instance, "awsInstanceId")',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('"aws.resource.id"'), r.rewritten);
    assert.ok(!r.rewritten.includes('awsInstanceId'));
  });

  it('does not leave backticks inside the quoted argument', () => {
    const r = rewriteDql(
      'fetch dt.entity.ec2_instance | fields iid = entityAttr(dt.entity.ec2_instance, "awsInstanceId")',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('"aws.resource.id"'), r.rewritten);
    assert.ok(!r.rewritten.includes('"`'), 'a backticked name inside quotes is not a field');
  });

  it('still backticks a dotted rename used as a BARE identifier', () => {
    const r = rewriteDql('fetch dt.entity.relational_database_service | fields e = rdsEngine', buildIndex([]));
    assert.ok(r.rewritten.includes('`db.system`'), r.rewritten);
  });
});

describe('rewriteDql — non-AWS entity selectors lose classicEntitySelector too', () => {
  it('translates a service tag selector against the CLASSIC dimension', () => {
    // The SERVICE smartscape node carries no tags at all, so the AWS route
    // (getNodeField(dim,"tags:aws")[k]) is null for every service. Reading the
    // classic entity's own tag list is what actually matches — verified against
    // the tenant at 150 rows either way.
    const r = rewriteDql(
      'timeseries v=avg(dt.service.request.response_time, filter:{in(dt.entity.service, classicEntitySelector("type(service),tag(\\"applicationci:cwi\\")"))}), by:{dt.entity.service}',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('in("applicationci:cwi", entityAttr(dt.entity.service, "tags"))'), r.rewritten);
    assert.ok(!r.rewritten.includes('classicEntitySelector'));
    assert.ok(!r.rewritten.includes('tags:aws'), 'services have no tags:aws');
  });

  it('matches entityName case-INSENSITIVELY, as the classic selector does', () => {
    // A plain contains() is case-sensitive and returned 349 of 454 services.
    const r = rewriteDql(
      'timeseries v=avg(dt.service.request.response_time, filter:{in(dt.entity.service, classicEntitySelector("type(service),entityName.contains(\\"Consumer\\")"))}), by:{dt.entity.service}',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('caseSensitive: false'), r.rewritten);
    assert.ok(!r.rewritten.includes('classicEntitySelector'));
  });

  it('preserves a [Context] tag prefix in the literal it matches', () => {
    const r = rewriteDql(
      'timeseries v=avg(dt.service.request.response_time, filter:{in(dt.entity.service, classicEntitySelector("type(service),tag(\\"[Environment]DT_RELEASE_STAGE:qa\\")"))}), by:{dt.entity.service}',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('"[Environment]DT_RELEASE_STAGE:qa"'), r.rewritten);
  });

  it('leaves the selector INTACT when a predicate cannot be translated', () => {
    // A half-converted filter would change what the tile matches — worse than
    // leaving a working classic selector in place.
    const r = rewriteDql(
      'timeseries v=avg(dt.service.request.response_time, filter:{in(dt.entity.service, classicEntitySelector("type(service),mzName(\\"Some Zone\\")"))}), by:{dt.entity.service}',
      buildIndex([])
    );
    assert.ok(r.rewritten.includes('classicEntitySelector'), 'kept whole');
    assert.ok(r.warnings.some((w) => w.kind === 'classic-entity-selector'));
  });
});

describe('`tags` is a record on the new side — string functions need toString()', () => {
  it('wraps a bare tags argument passed to a string matcher', () => {
    // Classic `tags` behaved like a string; the Smartscape column still exists
    // but is a RECORD, so the un-wrapped call matches nothing. Tenant-measured
    // on AWS_ECS_CLUSTER with "*fap*": classic 6, matchesPhrase(tags) 0,
    // matchesPhrase(toString(tags)) 12.
    const r = rewriteDql(
      'fetch `dt.entity.cloud:aws:ecs` | fieldsAdd tags, id | filter matchesPhrase(tags,"*fap*")',
      buildIndex([])
    );
    assert.match(r.rewritten, /matchesPhrase\(toString\(tags\)/);
  });

  it('leaves an already-wrapped tags read alone', () => {
    const r = rewriteDql(
      'fetch `dt.entity.cloud:aws:ecs` | filter contains(toString(tags), "fap")',
      buildIndex([])
    );
    assert.ok(!/toString\(toString\(/.test(r.rewritten), r.rewritten);
  });

  it('does not touch a self-defined tags column built from tags:aws', () => {
    // This is the shape our own tag passes emit and it is already correct.
    const r = rewriteDql(
      'fetch `dt.entity.cloud:aws:ecs` | fieldsAdd tags = toString(getNodeField(id, "tags:aws")) | filter contains(tags, "bbt")',
      buildIndex([])
    );
    assert.ok(!/toString\(toString\(/.test(r.rewritten), r.rewritten);
  });

  it('still converts the entity type itself', () => {
    const r = rewriteDql('fetch `dt.entity.cloud:aws:ecs` | fields id', buildIndex([]));
    assert.match(r.rewritten, /smartscapeNodes AWS_ECS_CLUSTER/);
  });
});

describe('Metric Streams -> polled equivalent', () => {
  const idx = { ...buildIndex([]), streamsPull: buildPullIndex([
    { key: 'cloud.aws.kafka.MaxOffsetLag.By.Cluster_Name.Consumer_Group.Topic', series: 31 },
  ]) } as any;

  it('swaps the key AND renames the dimensions to the polled spelling', () => {
    // Key-only swap leaves by:{cluster_name} pointing at a field the polled
    // metric does not have — the tile renders empty without erroring.
    const r = rewriteDql(
      'timeseries lag = avg(cloud.aws.kafka.maxOffsetLagByAccountIdClusterNameConsumerGroupRegionTopic), by:{cluster_name, consumer_group, topic}',
      idx
    );
    assert.match(r.rewritten, /cloud\.aws\.kafka\.MaxOffsetLag\.By\.Cluster_Name\.Consumer_Group\.Topic/);
    assert.match(r.rewritten, /by:\{`Cluster Name`, `Consumer Group`, Topic\}/);
    assert.ok(!r.warnings.some((w) => w.kind === 'metric-streams-blocked'));
  });

  it('still blocks when the tenant has no polled equivalent', () => {
    const r = rewriteDql(
      'timeseries v = avg(cloud.aws.amazonmq.queueSizeByAccountIdBrokerQueueRegion)',
      idx
    );
    assert.ok(r.warnings.some((w) => w.kind === 'metric-streams-blocked'));
  });

  it('blocks when no live inventory is loaded at all', () => {
    // Without discover-metrics we have no evidence, so the old behaviour stands.
    const r = rewriteDql(
      'timeseries lag = avg(cloud.aws.kafka.maxOffsetLagByAccountIdClusterNameConsumerGroupRegionTopic)',
      buildIndex([])
    );
    assert.ok(r.warnings.some((w) => w.kind === 'metric-streams-blocked'));
  });
});

describe('a surviving classicEntitySelector keeps its classic dimension', () => {
  it('leaves the dim classic when the selector is built with concat()', () => {
    // Pass 1.5 cannot parse a dynamically-built selector, so it stays classic.
    // Swapping the dim anyway yields in(dt.smartscape.X, classicEntitySelector(…)),
    // which matches a Smartscape id against classic ids: parses, returns nothing.
    const r = rewriteDql(
      'timeseries avg(cloud.aws.lambda.duration), by:{dt.entity.custom_device}, ' +
        'filter:{ in(dt.entity.custom_device,classicEntitySelector(concat("type(CUSTOM_DEVICE),tags([AWS]App",$appci,")"))) }',
      buildIndex([])
    );
    assert.match(r.rewritten, /in\(dt\.entity\.custom_device,\s*classicEntitySelector/);
    assert.doesNotMatch(r.rewritten, /in\(dt\.smartscape\.[\w.]+,\s*classicEntitySelector/);
  });

  it('still converts dimensions OUTSIDE the selector', () => {
    const r = rewriteDql(
      'timeseries avg(m), by:{dt.entity.ec2_instance}, filter: in(dt.entity.ec2_instance, classicEntitySelector("type(EC2_INSTANCE)"))',
      buildIndex([])
    );
    assert.match(r.rewritten.replace(/\s/g, ''), /by:\{dt\.smartscape\.aws_ec2_instance\}/);
  });

  it('is quote-aware — parens inside a string literal do not end the region', () => {
    // `concat("…tags([AWS]X:", $v, ")")` carries unbalanced parens inside
    // strings; a naive walker ends the region early and the guard misses.
    const r = rewriteDql(
      'timeseries avg(cloud.aws.lambda.duration), filter:{ in(dt.entity.custom_device,classicEntitySelector(concat("type(CUSTOM_DEVICE),tags([AWS]CI:",$v,")"))) }',
      buildIndex([])
    );
    assert.doesNotMatch(r.rewritten, /in\(dt\.smartscape\.[\w.]+,\s*classicEntitySelector/);
  });
});

describe('toString(tags) fires on any smartscapeNodes query', () => {
  it('wraps tags even when another pass produced the smartscapeNodes query', () => {
    // Pass 0.8 emits `smartscapeNodes "AWS*"` for the metric-less custom_device
    // list idiom WITHOUT setting didRewriteFetch. Gating on that flag left a
    // bare `tags` in its output, which renders empty (classic 6 rows, unwrapped
    // 0, toString 12). Seen on prod in ecsProcess and two copies of it.
    const r = rewriteDql(
      'smartscapeNodes "AWS*" | fields id, tags | filter matchesPhrase(tags, "letter")',
      buildIndex([])
    );
    assert.match(r.rewritten, /matchesPhrase\(toString\(tags\)/);
  });

  it('does not double-wrap an already-correct query', () => {
    const r = rewriteDql(
      'smartscapeNodes "AWS*" | filter matchesPhrase(toString(tags), "letter")',
      buildIndex([])
    );
    assert.doesNotMatch(r.rewritten, /toString\(toString\(/);
  });

  it('leaves a non-Smartscape query alone', () => {
    const q = 'fetch dt.entity.service | filter matchesPhrase(tags, "x")';
    assert.equal(rewriteDql(q, buildIndex([])).rewritten, q);
  });
});

describe('classic `contains(tags, "Key:value")` substring filters', () => {
  // Classic tags serialise to "Key:value" strings; the new tags:aws record
  // serialises to JSON (`{"ApplicationCI":"bbt"}`), so the classic substring
  // never appears. Measured on AWS_MSK_CLUSTER: classic 9 of 102 matched,
  // our toString() output 0 of 110, the record read 9 of 110.
  const q = (f: string) =>
    'timeseries avg = avg(cloud.aws.kafka.offline_partitions_count), by:{ dt.entity.custom_device}\n' +
    '| fieldsAdd tags = toString(entityAttr(dt.entity.custom_device, "tags"))\n' + f;

  it('reads the tag record by key instead of substring-matching it', () => {
    const r = rewriteDql(q('| filter contains(tags, "ApplicationCI:bbt")'), buildIndex([]));
    assert.match(r.rewritten, /contains\(tags\[ApplicationCI\], "bbt"\)/);
    assert.doesNotMatch(r.rewritten, /toString\(/);
  });

  it('strips the classic [AWS] tag prefix', () => {
    const r = rewriteDql(q('| filter contains(tags, "[AWS]env:prod")'), buildIndex([]));
    assert.match(r.rewritten, /contains\(tags\[env\], "prod"\)/);
  });

  it('resolves `location` from the node field, not a tag', () => {
    // location is the classic region auto-tag and is not universally present;
    // aws.region is a field on every AWS node.
    const r = rewriteDql(q('| filter contains(tags, "location:us-east-2")'), buildIndex([]));
    assert.match(r.rewritten, /matchesValue\(getNodeField\(dt\.smartscape\.aws_msk_cluster, "aws\.region"\), "us-east-2"\)/);
    assert.doesNotMatch(r.rewritten, /tags\[location\]/);
  });

  it('leaves ARN substring matches alone — `arn` is a value, not a tag key', () => {
    // 120 uses in the corpus. The value carries colons, which is the signal.
    const r = rewriteDql(q('| filter contains(tags, "arn:aws:kafka:us-east-2")'), buildIndex([]));
    assert.match(r.rewritten, /contains\(tags, "arn:aws:kafka:us-east-2"\)/);
    assert.doesNotMatch(r.rewritten, /tags\[arn\]/);
  });

  it('keeps toString() when the var is still used as a string elsewhere', () => {
    const r = rewriteDql(
      q('| filter contains(tags, "env:prod")\n| filter matchesPhrase(tags, "something")'),
      buildIndex([])
    );
    // The record is indexed inline so the surviving string use stays valid:
    // `tags` keeps its toString() binding and matchesPhrase still gets a string.
    assert.match(r.rewritten, /getNodeField\(dt\.smartscape\.aws_msk_cluster, "tags:aws"\)\[env\]/);
    assert.match(r.rewritten, /tags = toString\(getNodeField\(/);
    assert.match(r.rewritten, /matchesPhrase\(tags, "something"\)/);
  });
});

describe('by-clause pruning is scoped to the timeseries command', () => {
  // The dims come from the metric key, so they say nothing about any other
  // command's grouping. Pruning a `summarize … by:{}` dropped the value
  // columns the detector thresholds on — found on ZScaler EC2 Network
  // Throughput, where the author listed timeframe/interval/NetworkIn/
  // NetworkOut precisely so they would survive the summarize.
  const key = 'cloud.aws.ec2.NetworkIn.By.InstanceId';

  it('leaves a summarize by-clause untouched', () => {
    const q =
      `timeseries {NetworkIn = avg(${key})}, by:{dt.entity.custom_device}\n` +
      '| summarize {AppCI = takeFirst(AppCI)}, by:{timeframe, interval, NetworkIn, dt.entity.custom_device}';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /by:\{timeframe, interval, NetworkIn, dt\.smartscape\.aws_ec2_instance\}/);
  });

  it('still prunes the timeseries by-clause', () => {
    const q = `timeseries {NetworkIn = avg(${key})}, by:{dt.entity.custom_device, SomeOtherDim}`;
    const r = rewriteDql(q, buildIndex([]));
    assert.doesNotMatch(r.rewritten, /SomeOtherDim/);
  });
});

describe('classic `expand tags` + splitString extraction', () => {
  // expand of a record yields a single null row, so the whole block produces
  // nothing. Direct translation: read the key, drop the expand, change nothing
  // else — the surrounding summarize/takeFirst stays as the author wrote it.
  const q =
    'timeseries {CPU = avg(cloud.aws.ec2.cpu_utilization)}, by:{dt.entity.custom_device}\n' +
    '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
    '| expand tags\n' +
    '| fieldsAdd AppCI = if(contains(tags, "[AWS]ApplicationCI"), splitString(tags, "[AWS]ApplicationCI:")[1])\n' +
    '| fieldsAdd Region = if(contains(tags, "location:"), splitString(tags, "location:")[1])\n' +
    '| summarize {AppCI = takeFirst(AppCI)}, by:{dt.entity.custom_device}';

  it('reads the tag key directly and drops the expand', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /AppCI = tags\[ApplicationCI\]/);
    assert.doesNotMatch(r.rewritten, /expand tags/);
    assert.doesNotMatch(r.rewritten, /splitString/);
  });

  it('takes region from the node field, not the tag', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /Region = getNodeField\(dt\.smartscape\.aws_ec2_instance, "aws\.region"\)/);
  });

  it('preserves the surrounding shape rather than reworking it', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /summarize \{AppCI = takeFirst\(AppCI\)\}/);
  });

  it('keeps the expand when something still treats tags as a string', () => {
    const r = rewriteDql(q + '\n| filter contains(tags, "raw")', buildIndex([]));
    assert.match(r.rewritten, /expand tags/);
  });
});

describe('classic `expand tags` + matchesPhrase (Pass 2.73b)', () => {
  it('pairs a key filter with the bare-colon split and drops the expand', () => {
    // AAP _ JET _ UCD Flifo Solace Consumer v2. Measured on sfz80352: classic
    // prd 2,257 series, this translation prd 2,331.
    const q =
      'timeseries w = sum(cloud.aws.dynamodb.consumed_write_capacity_units_sum), by:{dt.entity.custom_device}\n' +
      '| fieldsAdd table = entityName(dt.entity.custom_device),\n' +
      'tags = entityAttr(dt.entity.custom_device, "tags")\n' +
      '| expand tags\n' +
      '| filter matchesPhrase(tags, "[AWS]env:") | fieldsAdd env = splitString(tags, ":")[1]\n' +
      '| filter in(env, $Environment)';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /filter isNotNull\(tags\[env\]\) \| fieldsAdd env = tags\[env\]/);
    assert.doesNotMatch(r.rewritten, /expand tags/);
    assert.doesNotMatch(r.rewritten, /splitString\(tags/);
    assert.match(r.rewritten, /filter in\(env, \$Environment\)/, 'the rest is left as written');
  });

  it('pairs each filter with its own split when the idiom repeats (append)', () => {
    const block = (m: string) =>
      `timeseries ${m} = sum(cloud.aws.dynamodb.consumed_write_capacity_units_sum), by:{dt.entity.custom_device}\n` +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n| expand tags\n' +
      '| filter matchesPhrase(tags, "[AWS]env:") | fieldsAdd env = splitString(tags, ":")[1]';
    const r = rewriteDql(`${block('a')}\n| append [\n${block('b')}\n]`, buildIndex([]));
    assert.equal(r.rewritten.match(/fieldsAdd env = tags\[env\]/g)?.length, 2);
    assert.doesNotMatch(r.rewritten, /expand tags|splitString\(tags/);
  });

  it('turns a phrase match on a whole Key:value tag into the same match on the key', () => {
    // EVD-ECR-Monitoring. Measured on sfz80352: classic 2 series, this form 2.
    const q =
      'timeseries i = avg(cloud.aws.lambda.invocations_sum), by:{dt.entity.custom_device}\n' +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
      '| expand tags\n' +
      '| filter matchesPhrase(tags, "[AWS]ApplicationCI:evd")';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /filter matchesPhrase\(tags\[ApplicationCI\], "evd"\)/);
    assert.doesNotMatch(r.rewritten, /expand tags/);
  });

  it("ignores the author's commented-out lines when deciding the expand can go", () => {
    const q =
      'timeseries d = avg(cloud.aws.lambda.duration), by:{dt.entity.custom_device}\n' +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
      '| expand tags\n' +
      '| filter matchesPhrase(tags, "[AWS]ApplicationCI:evd")\n' +
      '//| filter matchesPhrase(tags, "evd")';
    const r = rewriteDql(q, buildIndex([]));
    assert.doesNotMatch(r.rewritten, /\| expand tags/);
    assert.match(r.rewritten, /\/\/\| filter matchesPhrase\(tags, "evd"\)/, 'the comment itself is left alone');
  });
});

describe('classic tag `parse` idiom (Pass 2.73c)', () => {
  // 444 queries across the used-but-untracked dashboards, all this one pattern.
  const q =
    'timeseries cpu = avg(cloud.aws.ecs.cpu_utilization_by_service_name), by: {dt.entity.custom_device, ServiceName}\n' +
    '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
    '| fieldsAdd customProperties = entityAttr(dt.entity.custom_device, "customProperties")\n' +
    `| parse toString(arraySort(tags)), "LD 'ApplicationCI:'ALPHA:appci LD 'env:'ALPHA:env"\n` +
    '| fieldsRemove tags, customProperties\n' +
    '| filter in(appci, $ApplicationCI)';

  it('reads each parsed key from the record instead', () => {
    // Measured on sfz80352: top appci/env groups identical series-for-series.
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd appci = tags\[ApplicationCI\], env = tags\[env\]/);
    assert.doesNotMatch(r.rewritten, /parse toString\(arraySort\(tags\)\)/);
  });

  it('leaves everything around it as the author wrote it', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /fieldsRemove tags, customProperties/);
    assert.match(r.rewritten, /filter in\(appci, \$ApplicationCI\)/);
  });

  it('passes the tag-record lint once converted', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => /tag/.test(f.ruleId)), []);
  });

  it('reads the classic location tag from the region field', () => {
    const r = rewriteDql(q.replace("'env:'ALPHA:env", "'location:'ALNUM:loc"), buildIndex([]));
    assert.match(r.rewritten, /loc = getNodeField\(dt\.smartscape\.aws_ecs_cluster, "aws\.region"\)/);
  });

  it('keeps a lower() source lowercase and restores the key casing', () => {
    // 251 queries in the tracked backlog. Measured on sfz80352 (EC2 CPU): 32 of
    // 33 classic groups present with at least the classic series count.
    const r = rewriteDql(
      q.replace(
        `parse toString(arraySort(tags)), "LD 'ApplicationCI:'ALPHA:appci LD 'env:'ALPHA:env"`,
        `parse lower(toString(arraySort(tags))), "LD 'applicationci:'ALPHA:applicationci LD 'env:'ALPHA:env"`
      ),
      buildIndex([])
    );
    assert.match(r.rewritten, /\| fieldsAdd applicationci = lower\(tags\[ApplicationCI\]\), env = lower\(tags\[env\]\)/);
    assert.doesNotMatch(r.rewritten, /parse lower/);
  });

  it('accepts DATA, character-class value types, and backtick-quotes keys with colons', () => {
    const r = rewriteDql(
      q.replace(
        `"LD 'ApplicationCI:'ALPHA:appci LD 'env:'ALPHA:env"`,
        `"DATA 'env:' WORD:env LD '[AWS]Region:' [a-zA-Z0-9-]*:Region LD '[AWS]aws:cloudformation:stack-name:' ALPHA:stack"`
      ),
      buildIndex([])
    );
    assert.match(r.rewritten, /env = tags\[env\], Region = tags\[Region\], stack = tags\[`aws:cloudformation:stack-name`\]/);
  });

  it('reads the keys from tags a lookup brought in', () => {
    // EVD Lambda Errors is High for heartbeat-monitor (alert batch-15): classic 3
    // functions, the reviewer's fix the same 3, the parse on the record 0.
    const classic =
      'timeseries errors_sum = avg(cloud.aws.lambda.errors_sum), by: { dt.entity.custom_device }\n' +
      '| lookup [fetch `dt.entity.cloud:aws:lambda` | fields entity.name, id, tags | filter entity.name == "evd-heartbeat-monitor"], sourceField:dt.entity.custom_device, lookupField:id, fields: {entity.name,tags}\n' +
      '| filter matchesValue(tags,"[AWS]ApplicationCI:evd")\n' +
      `| parse toString(tags), "LD 'env:' ALPHA:env"\n` +
      '| filter env == "stg" OR env == "dev" OR env == "qa"\n' +
      '| fieldsRemove tags';
    const r = rewriteDql(classic, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd env = tags\[env\]\n\| filter env == "stg"/);
    assert.doesNotMatch(r.rewritten, /parse toString\(tags\)/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => /tag/.test(f.ruleId)), []);
  });

  it('leaves a region item from a lookup alone: there is no node to read aws.region from', () => {
    const q2 =
      'timeseries e = sum(`cloud.aws.lambda.Errors.By.FunctionName`), by: { dt.smartscape.aws_lambda_function }\n' +
      '| lookup [smartscapeNodes AWS_LAMBDA_FUNCTION | fields name, id, tags], sourceField:dt.smartscape.aws_lambda_function, lookupField:id, fields: {name,tags}\n' +
      `| parse toString(tags), "LD 'env:' ALPHA:env LD 'location:' ALNUM:loc"`;
    assert.match(rewriteDql(q2, buildIndex([])).rewritten, /parse toString\(tags\), "LD 'env:' ALPHA:env LD 'location:' ALNUM:loc"/);
  });

  it('reads the key for the first-matching-tag iCollectArray idiom (Pass 2.73e)', () => {
    // Kong Gateway : ECS Memory Utilization is High (alert batch-18): the
    // reviewer's key reads populated 270 of 270 series; this form left all null.
    const kong =
      'timeseries avg(cloud.aws.ecs.memory_utilization_by_service_name), by: { dt.source_entity, ServiceName, dt.entity.custom_device }\n' +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
      '| fieldsAdd applicationci=splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*[AWS]ApplicationCI*"), lower(tags[]))))[0], ":")[1]\n' +
      '| fieldsAdd env=splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*[AWS]Env*"), lower(tags[]))))[0], ":")[1]\n' +
      '| fieldsAdd region=splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*location*"), lower(tags[]))))[0], ":")[1]';
    const r = rewriteDql(kong, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd applicationci=lower\(tags\[ApplicationCI\]\)\n/);
    assert.match(r.rewritten, /\| fieldsAdd env=lower\(tags\[env\]\)\n/);
    assert.match(r.rewritten, /\| fieldsAdd region=lower\(getNodeField\(dt\.smartscape\.aws_ecs_cluster, "aws\.region"\)\)$/);
    assert.doesNotMatch(r.rewritten, /iCollectArray/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => /tag/.test(f.ruleId)), []);
  });

  it('takes the wrapped-condition and un-lowered forms, and leaves a literal that names no key', () => {
    const head =
      'timeseries m = avg(cloud.aws.ecs.memory_utilization_by_service_name), by: { dt.entity.custom_device }\n' +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n';
    const wrapped = rewriteDql(head + '| fieldsAdd a = splitString(arrayRemoveNulls(iCollectArray((if(matchesPhrase(tags[], "*applicationci*"), tags[], else: null))))[0], ":")[1]', buildIndex([]));
    assert.match(wrapped.rewritten, /\| fieldsAdd a = tags\[ApplicationCI\]$/);
    const text = head + '| fieldsAdd a = splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*ebi*"), lower(tags[]))))[0], ":")[1]';
    assert.match(rewriteDql(text, buildIndex([])).rewritten, /iCollectArray\(if\(matchesValue\(tags\[\], "\*ebi\*"\)/);
    const dotted = head + '| fieldsAdd mesh = splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*[AWS]kuma.io/mesh*"), lower(tags[]))))[0], ":")[1]';
    assert.match(rewriteDql(dotted, buildIndex([])).rewritten, /\| fieldsAdd mesh = lower\(tags\[`kuma\.io\/mesh`\]\)$/);
  });

  it('reads a lookup subquery\'s own node tags, region included', () => {
    // Prod Region Failover Events (tile 35): applicationci read inside the lookup.
    const q =
      'timeseries Total = sum(dt.cloud.aws.nlb.flow.active), by:{dt.entity.aws_network_load_balancer}\n' +
      '| lookup [\n  fetch dt.entity.aws_network_load_balancer\n' +
      '  | fieldsAdd applicationci=splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*[AWS]ApplicationCI*"), lower(tags[]))))[0], ":")[1]\n' +
      '  | fieldsAdd loc=splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*location*"), lower(tags[]))))[0], ":")[1]\n' +
      '], sourceField:dt.entity.aws_network_load_balancer, lookupField:id, fields:{applicationci, loc}\n' +
      '| filter isNotNull(applicationci)';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd applicationci=lower\(tags\[ApplicationCI\]\)\n/);
    assert.match(r.rewritten, /\| fieldsAdd loc=lower\(aws\.region\)\n/);
    assert.doesNotMatch(r.rewritten, /iCollectArray/);
  });

  it('reads a lookup subquery\'s own ARN as aws.arn, unless the lookup returns arn itself', () => {
    const q =
      'timeseries Total = sum(dt.cloud.aws.nlb.flow.active), by:{dt.entity.aws_network_load_balancer}\n' +
      '| lookup [fetch dt.entity.aws_network_load_balancer | fieldsAdd region = splitString(arn, ":")[3]], sourceField:dt.entity.aws_network_load_balancer, lookupField:id, fields:{region}';
    assert.match(rewriteDql(q, buildIndex([])).rewritten, /\| fieldsAdd region = splitString\(aws\.arn, ":"\)\[3\]\]/);
    const back = q.replace('fields:{region}', 'fields:{region, arn}');
    assert.match(rewriteDql(back, buildIndex([])).rewritten, /splitString\(arn, ":"\)\[3\]\]/);
  });

  it('reads the key for contains(toString(tags), "Key:value") written inline', () => {
    // ARL : Volare : Monitoring Services per Env (8 tiles in each tenant).
    const inline =
      'timeseries s = avg(cloud.aws.es.cluster_statusgreen_minimum_by_client_id), by: { dt.entity.custom_device}\n' +
      '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
      '| filter contains(toString(tags), "ApplicationCI:arl")';
    const r = rewriteDql(inline, buildIndex([]));
    assert.match(r.rewritten, /filter contains\(tags\[ApplicationCI\], "arl"\)/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => /tag/.test(f.ruleId)), []);
  });

  it('leaves a pattern it does not fully understand alone', () => {
    const odd = q.replace("LD 'env:'ALPHA:env", "LD 'env:' LD:rest");
    const r = rewriteDql(odd, buildIndex([]));
    assert.match(r.rewritten, /parse toString\(arraySort\(tags\)\)/);
  });

  it('leaves non-AWS entity tags alone (they really are an array)', () => {
    const svc =
      'fetch dt.entity.service\n| fieldsAdd tags\n' +
      `| parse toString(arraySort(tags)), "LD 'ApplicationCI:'ALPHA:appci"`;
    const r = rewriteDql(svc, buildIndex([]));
    assert.match(r.rewritten, /parse toString\(arraySort\(tags\)\)/);
  });
});

describe('expand is kept when the tag var is used as a string through a wrapper', () => {
  const q = (filter: string) =>
    'timeseries failed = sum(cloud.aws.sns.number_of_notifications_failed_sum), by:{dt.entity.custom_device}\n' +
    '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
    '| expand tags\n' +
    `| filter ${filter}`;

  it('translates contains(lower(tags), "key:value") to the key read, then drops the expand', () => {
    // BBT - SNS NumberOfNotificationsFailed (alert batch-02). Measured on
    // nic55601: classic 5 rows, this form 5, the reviewer's tags[ApplicationCI] == "bbt" 5.
    const r = rewriteDql(q('contains(lower(tags), "applicationci:bbt")'), buildIndex([]));
    assert.match(r.rewritten, /filter contains\(lower\(tags\[ApplicationCI\]\), "bbt"\)/);
    assert.doesNotMatch(r.rewritten, /expand tags/);
  });

  it('keeps the expand for a wrapped string use it cannot translate', () => {
    const r = rewriteDql(q('contains(lower(tags), "raw")'), buildIndex([]));
    assert.match(r.rewritten, /expand tags/);
  });
});

describe('alert batch 04–07 reviewer findings (2026-10-19)', () => {
  it('binds OpenSearch metrics to the node type that has nodes', () => {
    // nic55601: 0 AWS_OPENSEARCH_DOMAIN nodes vs 94 AWS_OPENSEARCHSERVICE_DOMAIN.
    const r = rewriteDql('timeseries v = avg(cloud.aws.es.cpu_utilization_maximum_by_client_id), by:{dt.entity.custom_device}', buildIndex([]));
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_opensearchservice_domain\}/);
  });

  const ec2Zone = (phrase: string) =>
    `timeseries c = avg(cloud.aws.ec2.cpu_utilization, filter: { matchesPhrase(entityAttr(dt.entity.custom_device, "managementZones"), "${phrase}") }), by: { dt.entity.custom_device }`;
  const ec2 = buildIndex([{ classicMetricId: 'cloud.aws.ec2.cpu_utilization', newDtMetricKey: 'cloud.aws.ec2.CPUUtilization.By.InstanceId', service: 'ec2' } as any]);

  it('decodes a zone phrase naming only the app to the app tag — every environment', () => {
    // CPN EC2 (batch-07): classic 9 rows, the reviewer's appci filter 100, ours 100.
    const r = rewriteDql(ec2Zone('CPN'), ec2);
    assert.doesNotMatch(r.rewritten, /managementZones/);
    assert.match(r.rewritten, /filter: \{ \(`aws\.tags\.applicationci` == "cpn"\) \}/);
  });

  it('decodes a full zone name to app AND env, with no zone download needed', () => {
    const r = rewriteDql(ec2Zone('CPN : PSS SEATS INVENTORY : QA'), ec2);
    assert.match(r.rewritten, /\(`aws\.tags\.applicationci` == "cpn" and `aws\.tags\.env` == "qa"\)/);
  });

  it('falls back to the downloaded zone rules for a name outside the convention', () => {
    const mzTags = new Map([['Technology : F5', [{ key: 'ApplicationCI', value: 'net' }]]]) as any;
    const r = rewriteDql(ec2Zone('Technology'), { ...ec2, mzTags });
    assert.match(r.rewritten, /\(`aws\.tags\.applicationci` == "net"\)/);
  });

  it('reads the node tags instead when the metric did not convert (no aws.tags dims there)', () => {
    const r = rewriteDql(ec2Zone('CPN'), buildIndex([]));
    assert.doesNotMatch(r.rewritten, /`aws\.tags\.applicationci`/);
  });

  it('leaves the zone filter (lint-blocked) when no zone matches', () => {
    const q = 'timeseries c = avg(cloud.aws.ec2.cpu_utilization, filter: { matchesPhrase(entityAttr(dt.entity.custom_device, "managementZones"), "NOPE") }), by: { dt.entity.custom_device }';
    const r = rewriteDql(q, { ...buildIndex([]), mzTags: new Map() as any });
    assert.ok(lintQuery(r.rewritten).some((f) => f.ruleId === 'management-zone-on-node'));
  });

  it('reads the tag record a smartscapeNodes lookup brings in', () => {
    // EPI QA (batches 05, 07): classic 1 row, reviewer 1, ours before this fix 0.
    const q =
      'timeseries m = sum(cloud.aws.kafka.messages_in_per_sec_sum_by_broker_idtopic), by: { Topic, dt.entity.custom_device }\n' +
      '| lookup [fetch `dt.entity.cloud:aws:kafka` | fields entity.name, id, tags], sourceField:dt.entity.custom_device, lookupField:id, fields: {entity.name,tags}\n' +
      '| filter matchesValue(tags,"[AWS]ApplicationCI:epi")';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /filter matchesValue\(tags\[ApplicationCI\], "epi"\)/);
  });

  it('keeps primary_tags.* in the by-clause', () => {
    // BJR - RDS Aurora DML Latency: pruning it made the later filter fail.
    const q = 'timeseries avg = avg(`cloud.aws.rds.DMLLatency.By.DBInstanceIdentifier`), by:{DBInstanceIdentifier, dt.smartscape.aws_rds_dbinstance, primary_tags.applicationci}\n| filter primary_tags.applicationci == "bjr"';
    assert.match(rewriteDql(q, buildIndex([])).rewritten, /by:\{DBInstanceIdentifier, dt\.smartscape\.aws_rds_dbinstance, primary_tags\.applicationci\}/);
  });

  it('aliases a classic Region dimension to aws.region instead of pruning it', () => {
    // CWE - DocDB ReplicaLag: pruning Region made the later filter fail.
    const q = 'timeseries v = avg(`cloud.aws.docdb.DBInstanceReplicaLag.By.DBInstanceIdentifier`), by: { DBInstanceIdentifier, Region }, interval: 1m\n| filter matchesValue(Region, "us-east-1")';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /by:\{DBInstanceIdentifier, Region = aws\.region\}/);
    assert.match(r.rewritten, /filter matchesValue\(Region, "us-east-1"\)/);
  });

  it('uses the instance-grain RDS variant when the query binds the instance node', () => {
    // nic55601: CommitLatency cluster variant 82 series, 0 with an instance id.
    const liveMetrics = { byKey: new Map([['cloud.aws.rds.CommitLatency.By.DBInstanceIdentifier', 319], ['cloud.aws.rds.CommitLatency.By.DBClusterIdentifier', 82]]), byBase: new Map() };
    const idx = { ...buildIndex([{ classicMetricId: 'cloud.aws.aurora.commit_latency', newDtMetricKey: 'cloud.aws.rds.CommitLatency.By.DBClusterIdentifier', service: 'rds' } as any]), liveMetrics };
    const r = rewriteDql('timeseries val = avg(cloud.aws.aurora.commit_latency), by:{dt.entity.custom_device}', idx);
    assert.match(r.rewritten, /`cloud\.aws\.rds\.CommitLatency\.By\.DBInstanceIdentifier`/);
    assert.match(r.rewritten, /dt\.smartscape\.aws_rds_dbinstance/);
  });
});

describe('alert batch-03 reviewer findings (2026-10-08)', () => {
  it('reads an MSK dimension by its real, spaced name and aliases it back', () => {
    // nic55601: by:{Broker_ID} 1 all-null series vs by:{`Broker ID`} 6.
    const r = rewriteDql(
      'timeseries m = avg(cloud.aws.kafka.messages_in_per_sec_by_broker_idtopic, filter:{Broker_ID == "1"}), by:{Topic, dt.entity.custom_device, Broker_ID}\n| filter Broker_ID != "2"',
      buildIndex([{ classicMetricId: 'cloud.aws.kafka.messages_in_per_sec_by_broker_idtopic', newDtMetricKey: 'cloud.aws.kafka.MessagesInPerSec.By.Broker_ID.Cluster_Name.Topic', service: 'kafka' } as any])
    );
    assert.match(r.rewritten, /by:\{Topic, dt\.smartscape\.aws_msk_cluster, Broker_ID = `Broker ID`\}/);
    assert.match(r.rewritten, /filter:\{`Broker ID` == "1"\}/);
    assert.match(r.rewritten, /\| filter Broker_ID != "2"/, 'later references keep the aliased name');
    assert.match(r.rewritten, /By\.Broker_ID\.Cluster_Name\.Topic/, 'the metric key itself is untouched');
  });

  it('converts a digit-led classic key instead of passing it through silently', () => {
    const r = rewriteDql(
      'timeseries `5xxerror_sum`=sum(cloud.aws.apigateway.5xxerror_sum),by:{dt.entity.custom_device}',
      buildIndex([{ classicMetricId: 'cloud.aws.apigateway.5xxerror_sum', newDtMetricKey: 'cloud.aws.apigateway.5XXError.By.ApiName', service: 'apigateway' } as any])
    );
    assert.match(r.rewritten, /sum\(`cloud\.aws\.apigateway\.5XXError\.By\.ApiName`\)/);
  });

  it('converts a key written with a space before the parenthesis', () => {
    // BTN - ELB 5XX errors (alert batch-29 prepare): went to review classic, marked clean.
    const r = rewriteDql(
      'timeseries e5=sum (cloud.aws.applicationelb.http_code_elb_5xx_count_sum), by:{dt.entity.custom_device}, interval: 1m',
      buildIndex([{ classicMetricId: 'cloud.aws.applicationelb.http_code_elb_5xx_count_sum', newDtMetricKey: 'cloud.aws.applicationelb.HTTPCode_ELB_5XX_Count.By.LoadBalancer', service: 'applicationelb' } as any])
    );
    assert.match(r.rewritten, /e5=sum\(`cloud\.aws\.applicationelb\.HTTPCode_ELB_5XX_Count\.By\.LoadBalancer`\)/);
    assert.ok(rewriteDql('timeseries e5=sum (cloud.aws.applicationelb.nope_sum)', buildIndex([])).warnings.length > 0, 'an unmapped key is reported, not passed through');
  });

  it('converts lowercase entityattr with a type: argument', () => {
    const r = rewriteDql(
      'timeseries e = sum(cloud.aws.lambda.errors_sum), by:{dt.entity.custom_device}\n| fieldsAdd arn_name = entityattr(dt.entity.custom_device, "arn", type:"dt.entity.cloud:aws:lambda")',
      buildIndex([])
    );
    assert.doesNotMatch(r.rewritten, /entityattr/i);
    assert.match(r.rewritten, /arn_name = getNodeField\(dt\.smartscape\.aws_lambda_function, "aws\.arn"\)/);
  });

  it('translates matchesValue on a classic Key:value tag to the same match on the key', () => {
    const r = rewriteDql(
      'timeseries e = sum(cloud.aws.lambda.errors_sum), by:{dt.entity.custom_device}, filter:{matchesValue(entityAttr(dt.entity.custom_device, "tags"), "[AWS]Team:edk")}',
      buildIndex([])
    );
    assert.match(r.rewritten, /matchesValue\(getNodeField\(dt\.smartscape\.aws_lambda_function, "tags:aws"\)\[Team\], "edk"\)/);
  });

  it('translates the wildcard "*[AWS]Key:value*" form too', () => {
    // CBS - APIGateway 5xx Error is High (alert batch-36 prepare): cbs-tagged series exist, the record match found none.
    const r = rewriteDql(
      'timeseries { sum(cloud.aws.apigateway.5xxerror_sum)},\nby: { dt.entity.custom_device },\nfilter: { matchesValue(entityAttr(dt.entity.custom_device, "tags"), "*[AWS]ApplicationCI:cbs*") }',
      buildIndex([{ classicMetricId: 'cloud.aws.apigateway.5xxerror_sum', newDtMetricKey: 'cloud.aws.apigateway.5XXError.By.ApiName', service: 'apigateway' } as any])
    );
    assert.doesNotMatch(r.rewritten, /\*\[AWS\]/);
    assert.match(r.rewritten, /matchesValue\((?:`aws\.tags\.applicationci`|getNodeField\(dt\.smartscape\.aws_apigateway_restapi, "tags:aws"\)\[ApplicationCI\]), "cbs\*"\)/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => f.severity === 'blocking').map((f) => f.ruleId), []);
  });

  it('translates "*Key:value*" without [AWS] only for a measured key', () => {
    // ETD - ECS and Redis Insights (25 tiles).
    const q = (lit: string) =>
      `timeseries c = avg(cloud.aws.ecs.cpu_utilization_by_service_name), by:{dt.entity.custom_device}\n| filter matchesValue(entityAttr(dt.entity.custom_device, "tags"), "${lit}")`;
    assert.match(rewriteDql(q('*env:stg*'), buildIndex([])).rewritten, /\[env\], "stg\*"\)/);
    assert.match(rewriteDql(q('*team:etd*'), buildIndex([])).rewritten, /"tags:aws"\), "\*team:etd\*"\)/);
    assert.match(rewriteDql(q(String.raw`*\[AWS\]ApplicationCI\:cbs*`), buildIndex([])).rewritten, /\[ApplicationCI\], "cbs\*"\)/);
  });

  // Classic `NOT matchesValue(tags, "[AWS]K:v")` is true for a resource without K. The record
  // read is null there, NOT null is null and `filter` drops the resource (Prod, 2026-12-01:
  // dql alerts tests, the Aurora replica-lag alert); coalesce keeps it.
  it('keeps untagged resources when the classic tag match is negated', () => {
    const r = rewriteDql(
      'timeseries { avg(cloud.aws.applicationelb.target_response_time_by_availability_zone_target_group)}, by: { dt.entity.custom_device, TargetGroup}\n' +
        '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
        '| filter NOT matchesValue(tags, "[AWS]ApplicationCI:cuw")\n' +
        'and NOT matchesValue(tags, "[AWS]ApplicationCI:cwa")\n' +
        'and NOT matchesValue(TargetGroup, "*ingress*")',
      buildIndex([])
    );
    assert.match(r.rewritten, /NOT coalesce\(matchesValue\(tags\[ApplicationCI\], "cuw"\), false\)/);
    assert.match(r.rewritten, /NOT coalesce\(matchesValue\(tags\[ApplicationCI\], "cwa"\), false\)/);
    assert.match(r.rewritten, /NOT matchesValue\(TargetGroup, "\*ingress\*"\)/, 'a dimension that is never null stays as it was');
  });

  it('keeps untagged resources for a negated tag in() compare and contains()', () => {
    const r = rewriteDql(
      'timeseries e = sum(cloud.aws.lambda.errors_sum), by:{dt.entity.custom_device}\n' +
        '| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n' +
        '| filter not in(tags, "[AWS]env:prd")\n| filter NOT contains(toString(tags), "ApplicationCI:bbt")',
      buildIndex([])
    );
    assert.doesNotMatch(r.rewritten, /\bnot\s+tags\[/i);
    assert.match(r.rewritten, /not coalesce\(tags\[env\] == "prd", false\)/);
    assert.match(r.rewritten, /NOT coalesce\(contains\([^)]*\[ApplicationCI\], "bbt"\), false\)/);
  });

  it('leaves a negated tag-record match the query already had alone', () => {
    const q = 'smartscapeNodes AWS_LAMBDA_FUNCTION\n| filter NOT matchesValue(tags[ApplicationCI], "cuw")';
    assert.equal(rewriteDql(q, buildIndex([])).rewritten, q);
  });
});

describe('tag keys are read with the casing resources actually use', () => {
  // Record access is case-sensitive, and classic queries spell the key however
  // the lowercased-string match let them. Measured on nic55601 across 1,484,907
  // AWS nodes: ApplicationCI 912,089 vs applicationci 62.
  const q = (lit: string) =>
    'timeseries avg = avg(cloud.aws.kafka.offline_partitions_count), by:{ dt.entity.custom_device}\n' +
    '| fieldsAdd tags = toString(entityAttr(dt.entity.custom_device, "tags"))\n' +
    `| filter contains(tags, "${lit}")`;

  it('corrects a lower-case applicationci literal', () => {
    const r = rewriteDql(q('applicationci:bbt'), buildIndex([]));
    assert.match(r.rewritten, /tags\[ApplicationCI\]/);
  });

  it('keeps env lower-case, which is what resources carry', () => {
    // env 883,673 vs Env 7,766 — the canonical form here is NOT capitalised.
    const r = rewriteDql(q('ENV:prod'), buildIndex([]));
    assert.match(r.rewritten, /tags\[env\]/);
  });

  it('leaves an unmeasured key exactly as written', () => {
    const r = rewriteDql(q('CostCentre:1234'), buildIndex([]));
    assert.match(r.rewritten, /tags\[CostCentre\]/);
  });
});

describe('Tier 5 name match keeps the dimensions classic named', () => {
  it('splits MWAA CPU by DatabaseRole, the metadata database, not by worker Cluster', () => {
    // Prod 2026-12-15: three "metadata DB writer CPU" alerts got the busier
    // By.Cluster.Environment (worker CPU), lost the DatabaseRole split, returned 0
    // series where classic had 2-4. Tier 4 strips `_by_database_role` before Tier 5.
    const live = {
      byKey: new Map([
        ['cloud.aws.mwaa.CPUUtilization.By.Cluster.Environment', 95],
        ['cloud.aws.mwaa.CPUUtilization.By.DatabaseRole.Environment', 52],
      ] as Array<[string, number]>),
      byBase: new Map([['cloud.aws.mwaa.CPUUtilization', ['cloud.aws.mwaa.CPUUtilization.By.Cluster.Environment', 'cloud.aws.mwaa.CPUUtilization.By.DatabaseRole.Environment']]]),
    };
    const r = rewriteDql(
      'timeseries cpu=avg(cloud.aws.mwaa.cpu_utilization_by_database_role),by:{dt.entity.custom_device,DatabaseRole}',
      { ...buildIndex([]), liveMetrics: live } as any
    );
    assert.match(r.rewritten, /`cloud\.aws\.mwaa\.CPUUtilization\.By\.DatabaseRole\.Environment`/);
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_mwaa_environment,\s*DatabaseRole\}/);
  });
});

describe('Pass 1.57 — the metric variant that covers the resources', () => {
  // nic55601 2026-10-27, distinct dt.smartscape_source.id over 3 days.
  const live = (entities: Record<string, number>) => {
    const byBase = new Map<string, string[]>();
    for (const k of Object.keys(entities)) {
      const b = k.slice(0, k.indexOf('.By.'));
      byBase.set(b, [...(byBase.get(b) ?? []), k]);
    }
    return { byKey: new Map(Object.keys(entities).map((k) => [k, 10] as [string, number])), byBase, entities: new Map(Object.entries(entities)) };
  };
  const idx = (classic: string, mapped: string, entities: Record<string, number>) => ({
    ...buildIndex([{ classicMetricId: classic, newDtMetricKey: mapped, service: 'x' } as any]),
    liveMetrics: live(entities),
  });

  it('moves to a finer variant that covers far more resources', () => {
    const r = rewriteDql(
      'timeseries val = avg(cloud.aws.es.cpu_utilization_maximum_by_client_id), interval:1m, by:{dt.entity.custom_device}',
      idx('cloud.aws.es.cpu_utilization_maximum_by_client_id', 'cloud.aws.es.CPUUtilization.By.ClientId.DomainName', {
        'cloud.aws.es.CPUUtilization.By.ClientId.DomainName': 8,
        'cloud.aws.es.CPUUtilization.By.ClientId.DomainName.NodeId': 92,
      }),
    );
    assert.match(r.rewritten, /CPUUtilization\.By\.ClientId\.DomainName\.NodeId/);
    assert.ok(r.warnings.some((w) => w.kind === 'dim-variant-override' && /8 resource\(s\) and this one 92/.test(w.text)));
  });

  it('moves to a coarser variant only when the query never uses the dropped dimensions', () => {
    const entities = {
      'cloud.aws.apigateway.Latency.By.ApiName.Method.Resource.Stage': 20,
      'cloud.aws.apigateway.Latency.By.ApiName.Stage': 118,
    };
    const ix = idx('cloud.aws.apigateway.latency', 'cloud.aws.apigateway.Latency.By.ApiName.Method.Resource.Stage', entities);
    const unused = rewriteDql('timeseries l = avg(cloud.aws.apigateway.latency), by:{aws.account.id, aws.region, ApiName}', ix);
    assert.match(unused.rewritten, /Latency\.By\.ApiName\.Stage\b(?!\.)/);
    const used = rewriteDql('timeseries l = avg(cloud.aws.apigateway.latency), by:{ApiName, Resource}', ix);
    assert.match(used.rewritten, /Latency\.By\.ApiName\.Method\.Resource\.Stage/, 'Resource is split on, so the coarser variant cannot serve');
  });

  it('needs at least twice the resources, and never touches instance vs cluster', () => {
    const near = rewriteDql(
      'timeseries v = avg(cloud.aws.es.free_storage_space)',
      idx('cloud.aws.es.free_storage_space', 'cloud.aws.es.FreeStorageSpace.By.ClientId.DomainName', {
        'cloud.aws.es.FreeStorageSpace.By.ClientId.DomainName': 8,
        'cloud.aws.es.FreeStorageSpace.By.ClientId.DomainName.NodeId': 12,
      }),
    );
    assert.match(near.rewritten, /FreeStorageSpace\.By\.ClientId\.DomainName`?\)/);
    const rds = rewriteDql(
      'timeseries v = avg(cloud.aws.rds.deadlocks)',
      idx('cloud.aws.rds.deadlocks', 'cloud.aws.rds.Deadlocks.By.DBClusterIdentifier', {
        'cloud.aws.rds.Deadlocks.By.DBClusterIdentifier': 83,
        'cloud.aws.rds.Deadlocks.By.DBInstanceIdentifier': 400,
      }),
    );
    assert.match(rds.rewritten, /Deadlocks\.By\.DBClusterIdentifier/);
  });

  it('does nothing without entity counts (older inventories)', () => {
    const ix = idx('cloud.aws.es.cpu', 'cloud.aws.es.CPUUtilization.By.ClientId.DomainName', {
      'cloud.aws.es.CPUUtilization.By.ClientId.DomainName': 8,
      'cloud.aws.es.CPUUtilization.By.ClientId.DomainName.NodeId': 92,
    });
    delete (ix.liveMetrics as any).entities;
    assert.match(rewriteDql('timeseries v = avg(cloud.aws.es.cpu)', ix).rewritten, /DomainName`?\)/);
  });
});

describe('Pass 2.52 — a node name inside a timeseries reads the metric dimension', () => {
  const ix = (classic: string, key: string) => buildIndex([{ classicMetricId: classic, newDtMetricKey: key, service: 'x' } as any]);

  it('filters on the series name dimension instead of looking up every node', () => {
    // nic55601: getNodeName == FunctionName on 5,027 of 5,027 series; the node
    // lookup failed at 24h ("subquery read too much data").
    const r = rewriteDql(
      'timeseries e = sum(cloud.aws.lambda.errors_sum, filter:{ startsWith(entityName(dt.entity.custom_device), "edk") }), by:{dt.entity.custom_device}\n| fieldsAdd n = entityName(dt.entity.custom_device)',
      ix('cloud.aws.lambda.errors_sum', 'cloud.aws.lambda.Errors.By.FunctionName'),
    );
    assert.match(r.rewritten, /filter:\{ startsWith\(FunctionName, "edk"\) \}/);
    assert.match(r.rewritten, /by:\{dt\.smartscape\.aws_lambda_function\}/);
    assert.match(r.rewritten, /\| fieldsAdd n = getNodeName\(dt\.smartscape\.aws_lambda_function\)/, 'after the timeseries the node read is cheap and stays');
  });

  it('uses the spaced MSK column, and field reads of "name" too', () => {
    const r = rewriteDql(
      'timeseries o = max(cloud.aws.kafka.offline_partitions_count, filter:{ contains(lower(entityAttr(dt.entity.custom_device, "name")), "cpn") }), by:{dt.entity.custom_device}',
      ix('cloud.aws.kafka.offline_partitions_count', 'cloud.aws.kafka.OfflinePartitionsCount.By.Cluster_Name'),
    );
    assert.match(r.rewritten, /contains\(lower\(`Cluster Name`\), "cpn"\)/);
  });

  it('leaves types whose node name is not the dimension, and authors\' own reads', () => {
    const kinesis = rewriteDql(
      'timeseries v = avg(cloud.aws.kinesis.incoming_records, filter:{ contains(entityName(dt.entity.custom_device), "ecp") }), by:{dt.entity.custom_device}',
      ix('cloud.aws.kinesis.incoming_records', 'cloud.aws.kinesis.IncomingRecords.By.StreamName'),
    );
    assert.doesNotMatch(kinesis.rewritten, /contains\(StreamName/, 'kinesis node names are ARNs');
    const own = 'timeseries e = sum(`cloud.aws.lambda.Errors.By.FunctionName`, filter:{ startsWith(getNodeName(dt.smartscape.aws_lambda_function), "edk") }), by:{dt.smartscape.aws_lambda_function}';
    assert.equal(rewriteDql(own, buildIndex([])).rewritten, own);
  });

  it('reads a load balancer name from LoadBalancer, which holds the classic name', () => {
    // Classic ALB/NLB entities are named `app/<name>/<id>`, exactly the series'
    // LoadBalancer dimension; the new node is named `<name>`. sfz80352 2026-12-15:
    // the Standard TargetResponseTime alert excludes "app/efh-services-ingress".
    const r = rewriteDql(
      'timeseries t = avg(cloud.aws.applicationelb.target_response_time, filter:{ not(contains(entityName(dt.entity.custom_device), "app/efh-services-ingress")) }), by:{dt.entity.custom_device}',
      ix('cloud.aws.applicationelb.target_response_time', 'cloud.aws.applicationelb.TargetResponseTime.By.LoadBalancer.TargetGroup'),
    );
    assert.match(r.rewritten, /filter:\{ not\(contains\(LoadBalancer, "app\/efh-services-ingress"\)\) \}/);
  });
});

describe('a load balancer name compared with its classic app/ or net/ form, after the timeseries', () => {
  const ix = buildIndex([{
    classicMetricId: 'cloud.aws.applicationelb.http_code_target_5xx_count_sum_by_availability_zone_target_group',
    newDtMetricKey: 'cloud.aws.applicationelb.HTTPCode_Target_5XX_Count.By.LoadBalancer.TargetGroup',
    service: 'applicationelb',
  } as any]);
  const classic = (filter: string) =>
    'timeseries v = sum(cloud.aws.applicationelb.http_code_target_5xx_count_sum_by_availability_zone_target_group), by:{ dt.entity.custom_device, TargetGroup}\n' +
    '| fieldsAdd app = entityName(dt.entity.custom_device)\n' + filter;

  it('rebuilds the classic name from the node ARN', () => {
    // BBT 5XX Increase: classic 17 series; node name ("noc-core-…") never starts
    // with "app/noc-core", so 0; the name from the ARN, 12 (no AZ split on this variant).
    const r = rewriteDql(classic('| filter startsWith(app, "app/noc-core")'), ix);
    assert.match(
      r.rewritten,
      /\| fieldsAdd app = splitString\(getNodeField\(dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer, "aws\.arn"\), "loadbalancer\/"\)\[1\]\n/,
      r.rewritten,
    );
  });

  it('keeps the auto-named column of a bare fieldsAdd entityName(x)', () => {
    // EFH TargetResponseTime: the later filter reads `dt.smartscape.….name`; reading
    // the ARN before the column was named left an unnamed expression (FIELD_DOES_NOT_EXIST).
    const r = rewriteDql(
      'timeseries v = sum(cloud.aws.applicationelb.http_code_target_5xx_count_sum_by_availability_zone_target_group), by:{ dt.entity.custom_device, TargetGroup}\n' +
        '| fieldsAdd entityName(dt.entity.custom_device)\n' +
        '| filter contains(dt.entity.custom_device.name, "app/efh-services-ingress")',
      ix,
    );
    assert.match(
      r.rewritten,
      /\| fieldsAdd `dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer\.name` = splitString\(getNodeField\(dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer, "aws\.arn"\), "loadbalancer\/"\)\[1\]\n/,
      r.rewritten,
    );
  });

  it('leaves the node name where no classic-form literal is compared', () => {
    const r = rewriteDql(classic('| filter contains(app, "noc-core")'), ix);
    assert.match(r.rewritten, /\| fieldsAdd app = getNodeName\(dt\.smartscape\.aws_elasticloadbalancingv2_loadbalancer\)\n/);
  });
});

describe('alert batch 21-26 prepare findings (2026-10-27)', () => {
  it('does not create dt.smartscape_source.id twice when the author already set it', () => {
    const q =
      'timeseries util = max(cloud.aws.dynamodb.AccountProvisionedWriteCapacityUtilization), interval:1m, by:{ aws.account.id } ' +
      '| fieldsAdd dt.source_entity = acct_id, dt.smartscape_source.id = acct_id';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd dt\.smartscape_source\.id = acct_id$/);
    const other = rewriteDql('timeseries v = max(cloud.aws.x.Y.By.Z) | fieldsAdd dt.smartscape_source.id = a, dt.source_entity = a', buildIndex([]));
    assert.match(other.rewritten, /\| fieldsAdd dt\.smartscape_source\.id = a$/);
  });

  it('reads a classic tag filter after the timeseries from the node record, not a missing dim', () => {
    const idx = buildIndex([{ classicMetricId: 'cloud.aws.kafka.max_offset_lag_sum_by_consumer_group_topic', newDtMetricKey: 'cloud.aws.kafka.MaxOffsetLag.By.Cluster_Name.Consumer_Group.Topic', service: 'kafka' } as any]) as any;
    idx.enrichedTags = new Set(['applicationci', 'env']);
    const r = rewriteDql(
      'timeseries val = avg(cloud.aws.kafka.max_offset_lag_sum_by_consumer_group_topic), interval:1m, by:{ dt.entity.custom_device, Topic}\n' +
        '| fieldsAdd entityAttr(dt.entity.custom_device, "tags")\n' +
        '| filter in(dt.entity.custom_device.tags, "[AWS]env:qa")',
      idx,
    );
    assert.doesNotMatch(r.rewritten, /\| filter `aws\.tags\.env`/, r.rewritten);
  });
});

describe('an AWS node’s own tags and customProperties (2026-10-28)', () => {
  // The ApplicationCI dropdown copied into 24 dashboards across both tenants.
  // nic55601: classic 445 values; translated literally, 0.
  const albDropdown =
    'fetch  dt.entity.aws_application_load_balancer\n' +
    '| expand appci = tags\n' +
    '| filter contains(appci, "ApplicationCI")\n' +
    '| expand env = tags\n' +
    '| filter contains(env, "env")\n' +
    '| fields appci\n' +
    '| fieldsAdd applicationci = (splitString(appci,":"))[1]\n' +
    '| fields applicationci\n' +
    '| dedup applicationci\n' +
    '| filterOut contains(applicationci,"ApplicationCI")';

  it('reads the key an aliased expand + contains picks, and its value split, from the record', () => {
    const r = rewriteDql(albDropdown, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd appci = tags\[ApplicationCI\]\n\| filter isNotNull\(appci\)\n/);
    assert.match(r.rewritten, /\| fieldsAdd env = tags\[env\]\n\| filter isNotNull\(env\)\n/);
    assert.match(r.rewritten, /\| fieldsAdd applicationci = appci\n/);
    assert.match(r.rewritten, /\| fields appci\n[\s\S]*\| dedup applicationci\n\| filterOut contains\(applicationci,"ApplicationCI"\)$/);
    assert.doesNotMatch(r.rewritten, /expand|splitString/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => f.ruleId === 'tags-record-treated-as-array'), []);
  });

  it('does the same when the author already wrote smartscapeNodes', () => {
    const r = rewriteDql(
      albDropdown.replace('fetch  dt.entity.aws_application_load_balancer', 'smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER'),
      buildIndex([]),
    );
    assert.match(r.rewritten, /\| fieldsAdd appci = tags\[ApplicationCI\]/);
  });

  it('leaves a contains() on a VALUE alone: it matched any tag, which a key read cannot', () => {
    // "ebi" picked 13 values out of Name and stack tags as well as ApplicationCI.
    const r = rewriteDql(albDropdown.replace('contains(appci, "ApplicationCI")', 'contains(appci, "ebi")'), buildIndex([]));
    assert.match(r.rewritten, /\| expand appci = tags/);
    assert.ok(lintQuery(r.rewritten).some((f) => f.ruleId === 'tags-record-treated-as-array'));
  });

  it('leaves an alias used any other way alone', () => {
    const r = rewriteDql(albDropdown.replace('| fields appci\n', '| fields appci, k = lower(appci)\n'), buildIndex([]));
    assert.match(r.rewritten, /\| expand appci = tags/);
  });

  it('keeps an application_load_balancer list to ALBs: the new node type holds NLBs too', () => {
    // nic55601: 4,885 app, 1,408 net, 2 gwy. Unfiltered, the dropdown gained 67 NLB-only values.
    const r = rewriteDql('fetch dt.entity.aws_application_load_balancer, from:-30m\n| fields entity.name', buildIndex([]));
    assert.equal(
      r.rewritten,
      'smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER, from:-30m\n| filter contains(aws.arn, ":loadbalancer/app/")\n| fields name',
    );
    const nlb = rewriteDql('fetch dt.entity.aws_network_load_balancer', buildIndex([]));
    assert.equal(nlb.rewritten, 'smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER | filter contains(aws.arn, ":loadbalancer/net/")');
    const sub = rewriteDql(
      'timeseries r = sum(cloud.aws.applicationelb.request_count_sum), by:{dt.entity.aws_application_load_balancer}\n' +
        '| lookup [fetch dt.entity.aws_application_load_balancer], sourceField:dt.entity.aws_application_load_balancer, lookupField:id',
      buildIndex([]),
    );
    assert.match(sub.rewritten, /\[smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER \| filter contains\(aws\.arn, ":loadbalancer\/app\/"\)\]/);
  });

  it('reads parsed tag keys from the node’s own record', () => {
    // EIF - AWS Lambda / CMT AWS Lambda & Logs dropdowns.
    const q =
      'fetch dt.entity.aws_lambda_function\n' +
      `| parse lower(toString(arraySort(tags))), "LD 'applicationci:'ALPHA:appci LD 'env:'ALPHA:env LD 'location:' [a-zA-Z0-9-]*:location"\n` +
      '| filter in(appci, array($appci))';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd appci = lower\(tags\[ApplicationCI\]\), env = lower\(tags\[env\]\), location = lower\(aws\.region\)\n/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => f.ruleId === 'tags-record-treated-as-array'), []);
    const already = rewriteDql(q.replace('fetch dt.entity.aws_lambda_function', 'smartscapeNodes AWS_LAMBDA_FUNCTION'), buildIndex([]));
    assert.match(already.rewritten, /\| fieldsAdd appci = lower\(tags\[ApplicationCI\]\)/);
  });

  it('keeps the line break after a commented-out bare fieldsAdd', () => {
    // Untitled notebookV: `// | fieldsAdd entityName(id)` swallowed the next, live,
    // `| fields …` line into the comment, so it silently stopped running. Naming
    // reads live code only (2026-12-18), so the comment is not named at all.
    const r = rewriteDql(
      'fetch `dt.entity.cloud:aws:ecs`\n// | fieldsAdd entityName(id)\n| fields id, entity.name\n',
      buildIndex([]),
    );
    assert.match(r.rewritten, /\n\/\/ \| fieldsAdd getNodeName\(id\)\n\| fields id, name\n$/);
  });

  it('reads the node’s own ARN from aws.arn', () => {
    // nic55601: 36 of 36 EIF Lambda nodes have aws.arn, none has arn.
    const q =
      'fetch dt.entity.aws_lambda_function\n' +
      `| parse arn, """LD 'lambda:' LDATA{0,9}:region ':' WORD:accountnumber LD 'function:' LDATA:functionname"""\n` +
      '| fields entity.name, arn';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /\| parse aws\.arn, """/);
    assert.match(r.rewritten, /\| fields name, aws\.arn$/);
    const own = rewriteDql('smartscapeNodes AWS_LAMBDA_FUNCTION\n| fieldsAdd arn = aws.arn\n| filter contains(arn, "x")', buildIndex([]));
    assert.match(own.rewritten, /fieldsAdd arn = aws\.arn\n\| filter contains\(arn, "x"\)/);
  });

  it('reads the region a customProperties parse extracted from aws.region', () => {
    // EA AWS Services Usage Dashboard's Region dropdown: classic us-east-1 + us-east-2,
    // translated literally one null. ~700 uses across the downloaded dashboards.
    // nic55601: 0 of 48,488 ECS/Lambda/ELBv2 nodes carry customProperties; all carry aws.region.
    const q =
      'timeseries cpu = avg(cloud.aws.ecs.cpu_utilization_by_service_name), by: {dt.entity.custom_device, ServiceName}\n' +
      '| fieldsAdd customProperties = entityAttr(dt.entity.custom_device, "customProperties")\n' +
      `| parse toString(customProperties), "LD 'REGION_NAME' LD DQS:region"\n` +
      '| fields region\n| dedup region';
    const r = rewriteDql(q, buildIndex([]));
    assert.match(r.rewritten, /\| fieldsAdd region = getNodeField\(dt\.smartscape\.aws_ecs_cluster, "aws\.region"\)\n/);
    assert.doesNotMatch(r.rewritten, /parse toString\(customProperties\)/);

    const native = rewriteDql(
      `fetch dt.entity.aws_lambda_function\n| parse toString(customProperties), "LD 'REGION_NAME' LD DQS:Region"`,
      buildIndex([]),
    );
    assert.match(native.rewritten, /\| fieldsAdd Region = aws\.region$/);

    const other = rewriteDql(q.replace(`"LD 'REGION_NAME' LD DQS:region"`, `"LD 'Version' LD DQS:region"`), buildIndex([]));
    assert.match(other.rewritten, /parse toString\(customProperties\)/);
  });
});

describe('a by-clause naming one column bare and backtick-quoted keeps one', () => {
  it('dedupes `dt.smartscape.X` against dt.smartscape.X', () => {
    // CBS - MSK ConnectionCount Sum (Prod batch-08): "would be created twice in the same command".
    const r = rewriteDql(
      'timeseries avg(cloud.aws.kafka.connection_count_sum_by_broker_id),\n  by: {dt.smartscape.aws_msk_cluster, `dt.entity.custom_device`,aws.account.id,broker_id}\n| fieldsAdd entity.name = entityName(`dt.entity.custom_device`)',
      buildIndex([])
    );
    const by = /by:\s*\{([^}]*)\}/.exec(r.rewritten)![1]!;
    assert.equal((by.match(/dt\.smartscape\.aws_msk_cluster/g) ?? []).length, 1, by);
    assert.match(by, /`Cluster Name`|aws\.account\.id/);
  });
});

describe('an entity type named only in a comment', () => {
  // CTH - RDS Aurora AuroraReplicaLag (lower): the classic config block named a
  // type with no mapping, which blocked the alert though the query never used it.
  const q =
    'timeseries val = avg(cloud.aws.ec.replication_lag_by_cache_node_id), interval:1m, by:{dt.entity.custom_device}' +
    '/*CLASSIC ALERT CONFIG\n\nQueryDefinition:{"entityFilter":{"dimensionKey":"dt.entity.cloud:aws:elasticache:cachecluster"}}*/';

  it('does not block the query', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.ok(!r.warnings.some((w) => w.kind === 'unmapped-entity-type'), JSON.stringify(r.warnings.map((w) => w.kind)));
  });

  it('still blocks the type used in live code', () => {
    const live = 'timeseries l = avg(cloud.aws.apigateway.latency), by:{ `dt.entity.cloud:aws:api_gateway:api` }';
    assert.ok(rewriteDql(live, buildIndex([])).warnings.some((w) => w.kind === 'unmapped-entity-type'));
  });
});

describe('Pass 2.9 — an entity column filled with classic ids is dropped', () => {
  // BTN- Log delivery stopped (alert batch-11): the reviewer deleted this line.
  const q =
    'timeseries v = sum(cloud.aws.logs.IncomingLogEvents.By.LogGroupName, default: 0), by: { LogGroupName }, interval: 1m' +
    '\n| fieldsAdd dt.entity.custom_device = if(LogGroupName == "/ecs/a-qa-taskDef", "CUSTOM_DEVICE-126D88C790455D17", else: "CUSTOM_DEVICE-B446D1E887C3A57D")';

  it('drops it, keeping the rest of the query', () => {
    const r = rewriteDql(q, buildIndex([]));
    assert.doesNotMatch(r.rewritten, /CUSTOM_DEVICE-/);
    assert.match(r.rewritten, /^timeseries v = sum\(cloud\.aws\.logs\.IncomingLogEvents\.By\.LogGroupName, default: 0\), by: \{ LogGroupName \}, interval: 1m$/);
    assert.ok(!r.warnings.some((w) => w.kind === 'classic-id-literal'));
  });

  it('takes a nested else-if chain', () => {
    const nested = q.replace('else: "CUSTOM_DEVICE-B446D1E887C3A57D")', 'else: if(LogGroupName == "b", "CUSTOM_DEVICE-B446D1E887C3A57D", else: "CUSTOM_DEVICE-0000000000000003"))');
    assert.doesNotMatch(rewriteDql(nested, buildIndex([])).rewritten, /CUSTOM_DEVICE-/);
  });

  it('leaves it when a value is not a classic id, or the column is read later', () => {
    const mixed = q.replace('else: "CUSTOM_DEVICE-B446D1E887C3A57D"', 'else: LogGroupName');
    assert.match(rewriteDql(mixed, buildIndex([])).rewritten, /CUSTOM_DEVICE-126D88C790455D17/);
    const used = q + '\n| summarize v = sum(arraySum(v)), by:{dt.entity.custom_device}';
    assert.match(rewriteDql(used, buildIndex([])).rewritten, /CUSTOM_DEVICE-126D88C790455D17/);
  });
});

describe('Prod alert batches 21-35 prepare findings (2026-12-18)', () => {
  it('names a bare fieldsAdd operand that a comment follows, and keeps the comment', () => {
    // ESW AuroraReplicaLag: a `//| filter …` line after the operand ended it at the
    // comment's `|`, so the later `.name` filter failed (FIELD_DOES_NOT_EXIST).
    // 143 Prod alerts end that way, most with the ported `/*CLASSIC ALERT CONFIG*/` block.
    const line =
      'timeseries val = avg(cloud.aws.docdb.write_latency), interval:1m, by:{dt.entity.custom_device}| fieldsAdd entityName(dt.entity.custom_device)';
    const named = /\| fieldsAdd `dt\.smartscape\.aws_docdb_dbcluster\.name` = getNodeName\(dt\.smartscape\.aws_docdb_dbcluster\)/;
    const slash = rewriteDql(`${line}\n\n//| filter dt.entity.custom_device == "x"\n| filter dt.entity.custom_device.name == "c1"`, buildIndex([]));
    assert.match(slash.rewritten, named);
    assert.match(slash.rewritten, /\n\n\/\/\| filter dt\.smartscape\.aws_docdb_dbcluster == "x"\n\| filter dt\.smartscape\.aws_docdb_dbcluster\.name == "c1"$/);
    const block = rewriteDql(`${line}/*CLASSIC ALERT CONFIG\n\nQueryDefinition:{"a":1}\n*/`, buildIndex([]));
    assert.match(block.rewritten, named);
    assert.match(block.rewritten, /\)\/\*CLASSIC ALERT CONFIG\n\nQueryDefinition:\{"a":1\}\n\*\/$/);
  });

  it('keeps a caseSensitive argument on the classic tag matchesValue', () => {
    // CPN EC2 CPU Utilization is High (batch-30) and CPN RDS DiskQueueDepth.
    const r = rewriteDql(
      'timeseries cpu_utilization = avg(cloud.aws.ec2.cpu_utilization), by: { dt.entity.custom_device }\n' +
        '| fieldsAdd tags = entityAttr(dt.entity.custom_device,"tags")\n' +
        '| filter matchesValue(tags,"*ApplicationCI:cpn*", caseSensitive:false)\n' +
        '| fieldsRemove tags',
      buildIndex([]),
    );
    assert.match(r.rewritten, /\| filter matchesValue\(tags\[ApplicationCI\], "cpn\*", caseSensitive:false\)\n/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => f.severity === 'blocking').map((f) => f.ruleId), []);
  });

  it('reads the classic integration’s ARN: and location: tags from aws.arn and aws.region', () => {
    // DHW SQS (batch-28). Classic devices carry a plain `ARN:arn\:aws\:…` tag (51,626 on
    // Prod) and `location:<region>` (110,785); no AWS tag uses either key, and the new
    // SQS nodes have aws.arn and aws.region on 5,014 of 5,014. The escaped quote inside
    // the pattern's character class used to end the string early.
    const r = rewriteDql(
      'timeseries sum(cloud.aws.sqs.approximate_number_of_messages_visible_sum ), by:{dt.entity.custom_device}\n' +
        '| fieldsAdd tags = entityAttr(dt.entity.custom_device,"tags")\n' +
        String.raw`| parse toString(tags), "LD 'ARN:' [^,^\"]*:arn"` + '\n' +
        String.raw`| parse toString(tags), "LD 'location:' [^,^\"]*:region"` + '\n' +
        '| fieldsAdd arn = unescape(arn)',
      buildIndex([]),
    );
    assert.match(r.rewritten, /\| fieldsAdd arn = getNodeField\(dt\.smartscape\.aws_sqs_queue, "aws\.arn"\)\n/);
    assert.match(r.rewritten, /\| fieldsAdd region = getNodeField\(dt\.smartscape\.aws_sqs_queue, "aws\.region"\)\n/);
    assert.doesNotMatch(r.rewritten, /parse toString/);
  });

  it('searches every tag for a keyless wildcard, as classic did', () => {
    // 18 ARL OpenSearch alerts and DRE ECS on Prod. Measured (ARL Average Cluster Node
    // CPU, 24h): classic 2 series, the record passed as is 0, toString() of it 2.
    const r = rewriteDql(
      'timeseries { avg(cloud.aws.es.cpu_utilization_average_by_client_id) }, by: { dt.entity.custom_device }, filter: { matchesValue(entityAttr(dt.entity.custom_device, "tags"), "*arl*") }',
      buildIndex([]),
    );
    assert.match(r.rewritten, /filter: \{ matchesValue\(toString\(getNodeField\(dt\.smartscape\.aws_opensearchservice_domain, "tags:aws"\)\), "\*arl\*"\) \}/);
    assert.deepEqual(lintQuery(r.rewritten).filter((f) => f.severity === 'blocking').map((f) => f.ruleId), []);
    const viaVar = rewriteDql(
      'timeseries c = avg(cloud.aws.ecs.cpu_reservation), by:{dt.entity.custom_device}\n| fieldsAdd tags = entityAttr(dt.entity.custom_device, "tags")\n| filter matchesValue(tags, "*dre*")',
      buildIndex([]),
    );
    assert.match(viaVar.rewritten, /\| filter matchesValue\(toString\(tags\), "\*dre\*"\)$/);
  });
});
