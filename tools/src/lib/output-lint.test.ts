import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { lintQuery, lintAsset, summarize, liveQuery } from './output-lint.ts';

const ids = (q: string) => lintQuery(q).map((f) => f.ruleId);

describe('output-lint — shapes proven to return nothing', () => {
  it('blocks an AWS tag read on a Smartscape SERVICE', () => {
    // 0 of 24,426 SERVICE nodes carry a non-null tags:aws. This exact form is
    // live in 3 published dashboards.
    assert.ok(
      ids('timeseries v=avg(dt.service.request.response_time, filter:{ getNodeField(dt.smartscape.service, "tags:aws")[applicationci] == "cuw" })')
        .includes('service-tags-null')
    );
  });

  it('blocks a Smartscape dim handed to classicEntitySelector', () => {
    assert.ok(
      ids('timeseries v=avg(m, filter:{ in(dt.smartscape.service, classicEntitySelector("type(service),tag(\\"a:b\\")")) })')
        .includes('classic-selector-smartscape-dim')
    );
  });

  it('blocks a classic relationship projection with a Smartscape dim', () => {
    // Verified live: DQL 400 FIELD_DOES_NOT_EXIST.
    assert.ok(
      ids('fetch dt.entity.custom_device | fieldsAdd c = accessible_by[dt.smartscape.aws_credentials][0]')
        .includes('classic-relationship-smartscape-dim')
    );
  });

  it('blocks a record handed to a string function', () => {
    assert.ok(
      ids('smartscapeNodes AWS_ECS_CLUSTER | filter matchesPhrase(tags, "*fap*")')
        .includes('record-passed-to-string-function')
    );
    // …and accepts the wrapped form.
    assert.ok(
      !ids('smartscapeNodes AWS_ECS_CLUSTER | filter matchesPhrase(toString(tags), "*fap*")')
        .includes('record-passed-to-string-function')
    );
  });

  it('blocks expanding the tag record of an AWS smartscapeNodes query', () => {
    // The published EA Infra Dashboard variable: 0 values where classic offered 445.
    const q =
      'smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER\n| expand appci = tags\n| filter contains(appci, "ApplicationCI")\n' +
      '| fieldsAdd applicationci = (splitString(appci,":"))[1]\n| dedup applicationci';
    assert.ok(ids(q).includes('tags-record-treated-as-array'));
    assert.ok(ids('smartscapeNodes AWS_SQS_QUEUE | expand tags').includes('tags-record-treated-as-array'));
    // The key read is the correct form.
    assert.ok(!ids('smartscapeNodes AWS_ELASTICLOADBALANCINGV2_LOADBALANCER | fields applicationci = tags[ApplicationCI] | dedup applicationci').includes('tags-record-treated-as-array'));
  });

  it('blocks parsing "Key:" out of the serialized tag record', () => {
    // EVD Lambda Errors (alert batch-15): classic 3 series, this form 0.
    const lookup =
      'timeseries e = sum(`cloud.aws.lambda.Errors.By.FunctionName`), by: { dt.smartscape.aws_lambda_function }\n' +
      '| lookup [smartscapeNodes AWS_LAMBDA_FUNCTION | fields name, id, tags], sourceField:dt.smartscape.aws_lambda_function, lookupField:id, fields: {name,tags}\n' +
      `| parse toString(tags), "LD 'env:' ALPHA:env"`;
    assert.ok(ids(lookup).includes('tags-record-treated-as-array'));
    const v = `timeseries e = sum(x), by:{dt.smartscape.aws_lambda_function}\n| fieldsAdd t = getNodeField(dt.smartscape.aws_lambda_function, "tags:aws")\n| parse lower(toString(t)), "LD 'env:' ALPHA:env"`;
    assert.ok(ids(v).includes('tags-record-treated-as-array'));
    assert.ok(!ids('smartscapeNodes AWS_LAMBDA_FUNCTION | parse toString(aws.arn), "LD \'function:\' DATA:fn"').includes('tags-record-treated-as-array'));
  });

  it('blocks a "Key:value" match on the tag record read inline', () => {
    const q = 'timeseries s = sum(x), by:{dt.smartscape.aws_apigateway_restapi}, filter: { matchesValue(getNodeField(dt.smartscape.aws_apigateway_restapi, "tags:aws"), "*[AWS]ApplicationCI:elt*") }';
    assert.ok(ids(q).includes('tag-record-in-string-comparison'));
    assert.ok(!ids('timeseries s = sum(x), by:{dt.smartscape.aws_apigateway_restapi}, filter: { matchesValue(getNodeField(dt.smartscape.aws_apigateway_restapi, "tags:aws")[ApplicationCI], "elt*") }').includes('tag-record-in-string-comparison'));
  });

  it('blocks iterating the tag record with iCollectArray', () => {
    // Kong Gateway : ECS Memory Utilization (alert batch-18): applicationci, env and region null on every series.
    const q =
      'timeseries m = avg(x), by:{dt.smartscape.aws_ecs_cluster}\n| fieldsAdd tags = getNodeField(dt.smartscape.aws_ecs_cluster, "tags:aws")\n' +
      '| fieldsAdd applicationci=splitString(arrayRemoveNulls(iCollectArray(if(matchesValue(tags[], "*[AWS]ApplicationCI*"), lower(tags[]))))[0], ":")[1]';
    assert.ok(ids(q).includes('tags-record-treated-as-array'));
    assert.ok(!ids('fetch dt.entity.host | fieldsAdd t = arrayFirst(iCollectArray(if(matchesValue(tags[], "*env*"), tags[])))').includes('tags-record-treated-as-array'));
  });

  it('blocks the emr_ec2 namespace the connection never emits', () => {
    assert.ok(ids('timeseries v=avg(`cloud.aws.emr_ec2.HDFSUtilization.By.JobFlowId`)').includes('emr-ec2-namespace'));
  });

  it('blocks a padded literal given to the ~ match operator', () => {
    // `~` matches, it does not test substrings: the padded form returned 0 rows
    // where the trimmed form returned 1.
    assert.ok(ids('filter getNodeField(dt.smartscape.service, "name") ~ " United.Mobile.Api"').includes('match-operator-padded-literal'));
    assert.ok(!ids('filter getNodeField(dt.smartscape.service, "name") ~ "United.Mobile.Api"').includes('match-operator-padded-literal'));
  });
});

describe('output-lint — advisories, not blockers', () => {
  it('flags a Smartscape name filter as a semantics change', () => {
    const f = lintQuery('filter contains(getNodeField(dt.smartscape.service, "name"), "United")');
    const hit = f.find((x) => x.ruleId === 'smartscape-name-semantics');
    assert.ok(hit);
    // Advisory: it may well be correct — the names simply differ between models.
    assert.equal(hit!.severity, 'advisory');
  });

  it('flags an unconverted Metric Streams key without blocking it', () => {
    const f = lintQuery('timeseries v=avg(cloud.aws.kafka.maxOffsetLagByAccountIdClusterNameRegion)');
    assert.equal(f.find((x) => x.ruleId === 'metric-streams-left-unconverted')!.severity, 'advisory');
  });
});

describe('output-lint — does not fire on correct output', () => {
  it('accepts the verified service tag and name forms', () => {
    assert.deepEqual(ids('timeseries v=avg(m, filter:{ in("applicationci:cuw", entityAttr(dt.entity.service, "tags")) })'), []);
    assert.deepEqual(ids('timeseries v=avg(m, filter:{ contains(entityName(dt.entity.service), "United", caseSensitive: false) })'), []);
  });

  it('accepts a converted AWS metric query', () => {
    assert.deepEqual(
      ids('timeseries v=avg(`cloud.aws.kafka.MaxOffsetLag.By.Cluster_Name.Topic`), by:{`Cluster Name`, Topic}'),
      []
    );
  });
});

describe('output-lint — mechanics', () => {
  it('lints what RUNS, not the [CCT-ORIGINAL] reference comment', () => {
    // Staged copies carry the classic query as a `//` block. Linting that would
    // flag every asset for constructs it no longer executes.
    const q = '// getNodeField(dt.smartscape.service, "tags:aws")[x] == "y"\ntimeseries v=avg(m)';
    assert.deepEqual(ids(q), []);
    assert.match(liveQuery(q), /^timeseries/);
  });

  it('walks an asset and reports where each finding lives', () => {
    const asset = { tiles: { '7': { query: 'filter getNodeField(dt.smartscape.service, "tags:aws")[a] == "b"' } } };
    const f = lintAsset(asset);
    assert.equal(f.length, 1);
    assert.match(f[0]!.location, /7/);
  });

  it("skips a notebook section's stored result: it records the query of a past run, which never runs again", () => {
    const bad = 'filter getNodeField(dt.smartscape.service, "tags:aws")[a] == "b"';
    const notebook = {
      sections: [
        { state: { input: { value: 'timeseries v=avg(m)' }, result: { input: { value: bad }, value: { metadata: { grail: { query: bad } } } } } },
        { state: { input: { value: bad } } },
      ],
    };
    const f = lintAsset(notebook);
    assert.equal(f.length, 1);
    assert.match(f[0]!.location, /^sections\/1\/state\/input/);
  });

  it('separates blocking from advisory in the summary', () => {
    const f = lintAsset({
      a: { query: 'filter getNodeField(dt.smartscape.service, "tags:aws")[a] == "b"' },
      b: { query: 'timeseries v=avg(cloud.aws.kafka.fooByAccountIdRegion)' },
    });
    const s = summarize(f);
    assert.equal(s.blocking, 1);
    assert.equal(s.advisory, 1);
  });
});

describe('output-lint — an unclosed block comment', () => {
  it('runs to the end of the query, so nothing after /* is linted', () => {
    const q = 'timeseries v=avg(m)\n| fields v\n/*| fieldsAdd tags = getNodeField(x, "tags:aws")\n| filter contains(toString(tags), "ApplicationCI:arl")';
    assert.deepEqual(lintQuery(q), []);
    assert.equal(liveQuery(q).trim(), 'timeseries v=avg(m)\n| fields v');
  });
});

describe('output-lint — ignores code the engine never runs', () => {
  it('skips constructs parked inside a /* … */ block', () => {
    // Reviewers keep an old version of a query in a block comment. Flagging it
    // trains people to ignore the lint.
    const q = '/* filter getNodeField(dt.smartscape.service, "tags:aws")[a] == "b" */\ntimeseries v=avg(m)';
    assert.deepEqual(lintQuery(q).map((f) => f.ruleId), []);
  });

  it('still flags the same construct when it is live', () => {
    const q = '/* an old note */\nfilter getNodeField(dt.smartscape.service, "tags:aws")[a] == "b"';
    assert.ok(lintQuery(q).some((f) => f.ruleId === 'service-tags-null'));
  });
});

describe('custom-properties-on-node', () => {
  // nic55601 2026-10-28: 0 of 48,488 AWS nodes carry customProperties.
  const fires = (q: string) => lintQuery(q).some((f) => f.ruleId === 'custom-properties-on-node');
  const ecs =
    'timeseries c = avg(`cloud.aws.ecs.CPUUtilization.By.ClusterName.ServiceName`), by:{dt.smartscape.aws_ecs_cluster}\n' +
    '| fieldsAdd customProperties = getNodeField(dt.smartscape.aws_ecs_cluster, "customProperties")\n';

  it('blocks reading a key of a node’s customProperties', () => {
    assert.equal(fires('timeseries c = avg(m), by:{dt.smartscape.aws_ecs_cluster}\n| fieldsAdd v = getNodeField(dt.smartscape.aws_ecs_cluster, "customProperties")[Version]'), true);
    assert.equal(fires(ecs + '| fieldsAdd v = customProperties[Version]'), true);
    assert.equal(fires(ecs + `| parse toString(customProperties), "LD 'Version' LD DQS:v"`), true);
    assert.equal(fires(`smartscapeNodes AWS_LAMBDA_FUNCTION\n| fieldsAdd v = customProperties[Version]`), true);
  });

  it('passes an assignment that nothing reads', () => {
    assert.equal(fires(ecs + '| fieldsRemove customProperties'), false);
  });

  it('leaves a classic entity query alone, where the field exists', () => {
    assert.equal(fires('fetch dt.entity.custom_device\n| fieldsAdd r = customProperties[REGION_NAME]'), false);
  });
});

describe('tag-record-in-string-comparison', () => {
  const base =
    'timeseries failed = sum(`cloud.aws.sns.NumberOfNotificationsFailed.By.TopicName`), by:{dt.smartscape.aws_sns_topic}\n' +
    '| fieldsAdd tags = getNodeField(dt.smartscape.aws_sns_topic, "tags:aws")\n';
  const fires = (q: string) =>
    lintAsset({ query: q }).some((f) => f.ruleId === 'tag-record-in-string-comparison');

  it('flags lower() applied to the record', () => {
    // Measured: 0 of 343 series vs 4 for the key read.
    assert.equal(fires(base + '| filter contains(lower(tags), "applicationci:bbt")'), true);
  });

  it('flags a classic "Key:value" literal matched against the record', () => {
    assert.equal(fires(base + '| filter contains(toString(tags), "ApplicationCI:bbt")'), true);
  });

  it('passes the corrected key read', () => {
    assert.equal(fires(base + '| filter tags[ApplicationCI] == "bbt"'), false);
  });

  it('passes case-folding on the VALUE, which is a string', () => {
    assert.equal(fires(base + '| filter lower(tags[ApplicationCI]) == "bbt"'), false);
  });

  it('leaves ARN substring matches alone — the value carries colons', () => {
    assert.equal(fires(base + '| filter contains(toString(tags), "arn:aws:sns:us-east-2")'), false);
  });
});

describe('classic-entity-id-vs-smartscape-dim', () => {
  const fires = (q: string) =>
    lintAsset({ query: q }).some((f) => f.ruleId === 'classic-entity-id-vs-smartscape-dim');

  it('flags a Smartscape dim compared to a classic CUSTOM_DEVICE id (the pinned OpenSearch detector)', () => {
    // Measured: classic query 1 record, this form 0.
    assert.equal(
      fires('timeseries min(`cloud.aws.es.FreeStorageSpace.By.ClientId`), filter: { dt.smartscape.aws_opensearch_domain == "CUSTOM_DEVICE-CFF4D22E40425D17" }'),
      true
    );
  });

  it('flags != and in() forms, including a toString-wrapped dim', () => {
    assert.equal(fires('| filter dt.smartscape.aws_ec2_instance != "HOST-0123456789ABCDEF"'), true);
    assert.equal(fires('| filter in(dt.smartscape.aws_ec2_instance, "HOST-0123456789ABCDEF")'), true);
    assert.equal(fires('| filter toString(dt.smartscape.aws_ec2_instance) == "HOST-0123456789ABCDEF"'), true);
    // The brace-set form (EAI DocDB, batch 21 prepare): staged as soft, returned nothing.
    assert.equal(fires('| filter in(toString(dt.smartscape.aws_docdb_dbcluster), { "CUSTOM_DEVICE-6358AFB836FFAF55", "CUSTOM_DEVICE-7CB3F03A6CF85AC9" })'), true);
  });

  it('passes a Smartscape id literal, which IS in the right id space', () => {
    assert.equal(fires('| filter dt.smartscape.aws_ec2_instance == "AWS_EC2_INSTANCE-0123456789ABCDEF"'), false);
  });

  it('does not fire on a legitimate classic filter beside an unrelated converted dim', () => {
    // Non-AWS entities are left classic on purpose; only a DIRECT comparison is the defect.
    assert.equal(
      fires('timeseries avg(x), by:{dt.smartscape.aws_ec2_instance}\n| filter dt.entity.host == "HOST-0123456789ABCDEF"'),
      false
    );
  });

  it('ignores a classic id inside a // comment', () => {
    assert.equal(
      fires('timeseries avg(x), by:{dt.smartscape.aws_ec2_instance}\n// was: dt.smartscape.aws_ec2_instance == "HOST-0123456789ABCDEF"'),
      false
    );
  });
});
