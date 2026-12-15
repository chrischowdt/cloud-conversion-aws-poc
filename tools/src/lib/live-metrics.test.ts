import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  matchLiveMetricByName,
  metricBase,
  preferPopulatedVariant,
  type LiveMetricsIndex,
} from './live-metrics.ts';

/** Build a LiveMetricsIndex from a plain {key: count} map, the way the loader does. */
function buildLive(metrics: Record<string, number>): LiveMetricsIndex {
  const byKey = new Map<string, number>();
  const byBase = new Map<string, string[]>();
  for (const [key, count] of Object.entries(metrics)) {
    if (count <= 0) continue;
    byKey.set(key, count);
    const base = metricBase(key);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(key);
  }
  return { byKey, byBase };
}

describe('metricBase', () => {
  it('strips a single .By.<Dim> suffix', () => {
    assert.equal(
      metricBase('cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier'),
      'cloud.aws.rds.DatabaseConnections'
    );
  });

  it('strips a multi-dimension .By suffix', () => {
    assert.equal(
      metricBase('cloud.aws.apigateway.Count.By.ApiId.Stage'),
      'cloud.aws.apigateway.Count'
    );
  });

  it('returns the key unchanged when there is no .By. segment', () => {
    assert.equal(metricBase('cloud.aws.lambda.Invocations'), 'cloud.aws.lambda.Invocations');
  });
});

describe('preferPopulatedVariant', () => {
  it('keeps a key that has its own live series (no override)', () => {
    const live = buildLive({ 'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier': 109 });
    const r = preferPopulatedVariant(live, 'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier');
    assert.equal(r.overrode, false);
    assert.equal(r.key, 'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier');
    assert.equal(r.count, 109);
  });

  it('repairs the verified nic55601 case: empty cluster dim → populated instance dim', () => {
    // The DAC maps aurora connections to the cluster dim, which has 0 series.
    const live = buildLive({
      'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier': 109,
      // cluster variant intentionally absent (0 series).
    });
    const r = preferPopulatedVariant(live, 'cloud.aws.rds.DatabaseConnections.By.DBClusterIdentifier');
    assert.equal(r.overrode, true);
    assert.equal(r.from, 'cloud.aws.rds.DatabaseConnections.By.DBClusterIdentifier');
    assert.equal(r.key, 'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier');
    assert.equal(r.count, 109);
  });

  it('picks the most-populated sibling when several exist', () => {
    const live = buildLive({
      'cloud.aws.x.M.By.A': 5,
      'cloud.aws.x.M.By.B': 200,
      'cloud.aws.x.M.By.C': 30,
    });
    const r = preferPopulatedVariant(live, 'cloud.aws.x.M.By.Z');
    assert.equal(r.overrode, true);
    assert.equal(r.key, 'cloud.aws.x.M.By.B');
    assert.equal(r.count, 200);
  });

  it('breaks count ties by preferring the fewest dimensions', () => {
    const live = buildLive({
      'cloud.aws.x.M.By.A.B': 50,
      'cloud.aws.x.M.By.A': 50,
    });
    const r = preferPopulatedVariant(live, 'cloud.aws.x.M.By.Q');
    assert.equal(r.overrode, true);
    assert.equal(r.key, 'cloud.aws.x.M.By.A'); // single dim wins the tie
  });

  it('does NOT override when the empty key has no populated sibling', () => {
    const live = buildLive({ 'cloud.aws.other.M.By.A': 10 });
    const r = preferPopulatedVariant(live, 'cloud.aws.x.M.By.Z');
    assert.equal(r.overrode, false);
    assert.equal(r.key, 'cloud.aws.x.M.By.Z');
    assert.equal(r.count, 0);
  });

  it('does not cross metric boundaries (different base is not a sibling)', () => {
    // Same service, different metric name → not a sibling.
    const live = buildLive({ 'cloud.aws.rds.FreeableMemory.By.DBInstanceIdentifier': 88 });
    const r = preferPopulatedVariant(live, 'cloud.aws.rds.DatabaseConnections.By.DBClusterIdentifier');
    assert.equal(r.overrode, false);
    assert.equal(r.count, 0);
  });

  it('DOES swap to a single-series target at the default threshold (≥1)', () => {
    // Our key has no series at all, so the choice is "nothing" vs "something".
    // Reviewers made exactly this call by hand on rds.Deadlocks — leaving the
    // dead variant in place just meant a guaranteed-empty panel to diagnose.
    const live = buildLive({ 'cloud.aws.states.ExecutionsStarted.By.StateMachineArn': 1 });
    const r = preferPopulatedVariant(live, 'cloud.aws.states.ExecutionsStarted.By.Region.StateMachineArn');
    assert.equal(r.overrode, true);
    assert.equal(r.key, 'cloud.aws.states.ExecutionsStarted.By.StateMachineArn');
  });

  it('still refuses when the caller demands stronger evidence', () => {
    const live = buildLive({ 'cloud.aws.states.ExecutionsStarted.By.StateMachineArn': 1 });
    const r = preferPopulatedVariant(live, 'cloud.aws.states.ExecutionsStarted.By.Region.StateMachineArn', 5);
    assert.equal(r.overrode, false);
  });

  it('DOES swap to a single-series target when minSeries is lowered to 1', () => {
    const live = buildLive({ 'cloud.aws.states.ExecutionsStarted.By.StateMachineArn': 1 });
    const r = preferPopulatedVariant(
      live,
      'cloud.aws.states.ExecutionsStarted.By.Region.StateMachineArn',
      1
    );
    assert.equal(r.overrode, true);
    assert.equal(r.key, 'cloud.aws.states.ExecutionsStarted.By.StateMachineArn');
    assert.equal(r.count, 1);
  });

  it('honors a raised threshold (≥100 keeps a 47-series swap from firing)', () => {
    const live = buildLive({ 'cloud.aws.es.CPUUtilization.By.ClientId.DomainName.NodeId': 47 });
    const r = preferPopulatedVariant(live, 'cloud.aws.es.CPUUtilization.By.ClientId.DomainName', 100);
    assert.equal(r.overrode, false);
  });

  it('never overrides a populated key to a different sibling', () => {
    // Both populated; the requested one wins because it has its own data.
    const live = buildLive({
      'cloud.aws.x.M.By.A': 3,
      'cloud.aws.x.M.By.B': 999,
    });
    const r = preferPopulatedVariant(live, 'cloud.aws.x.M.By.A');
    assert.equal(r.overrode, false);
    assert.equal(r.key, 'cloud.aws.x.M.By.A');
    assert.equal(r.count, 3);
  });
});


describe('matchLiveMetricByName', () => {
  const index: LiveMetricsIndex = {
    byKey: new Map([
      ['cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier', 109],
      ['cloud.aws.rds.DatabaseConnections.By.DBClusterIdentifier', 0],
      ['cloud.aws.applicationelb.HTTPCode_Target_5XX_Count.By.LoadBalancer', 12],
      ['cloud.aws.apigateway.Latency.By.ApiName', 3],
      ['cloud.aws.ec2.CPUUtilization.By.InstanceId', 40],
    ]),
    byBase: new Map(),
  };

  it('matches a classic snake_case name to the live PascalCase metric', () => {
    // The tables miss this one; the metric is flowing all the same.
    assert.equal(
      matchLiveMetricByName(index, 'cloud.aws.rds.database_connections'),
      'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier'
    );
  });

  it('strips the statistic suffix classic bakes into the name', () => {
    assert.equal(
      matchLiveMetricByName(index, 'cloud.aws.applicationelb.http_code_target_5xx_count_sum'),
      'cloud.aws.applicationelb.HTTPCode_Target_5XX_Count.By.LoadBalancer'
    );
  });

  it('strips a trailing _by_<dims> segment', () => {
    assert.equal(
      matchLiveMetricByName(index, 'cloud.aws.rds.database_connections_sum_by_region_engine_name'),
      'cloud.aws.rds.DatabaseConnections.By.DBInstanceIdentifier'
    );
  });

  it('never crosses service namespaces', () => {
    // `latency` exists under apigateway; it must not satisfy an rds lookup.
    assert.equal(matchLiveMetricByName(index, 'cloud.aws.rds.latency'), undefined);
  });

  it('returns undefined when nothing is flowing for that name', () => {
    assert.equal(matchLiveMetricByName(index, 'cloud.aws.mwaa.queued_tasks_sum'), undefined);
  });

  it('matches a metric name with a dot, and the services classic spells differently', () => {
    // es ClusterStatus.red: classic = new on 86 of 86 Lower domains; kinesis 150 of 151 streams.
    const live: LiveMetricsIndex = {
      byKey: new Map([
        ['cloud.aws.es.ClusterStatus.red.By.ClientId.DomainName', 93],
        ['cloud.aws.es.ClusterStatus.yellow.By.ClientId.DomainName', 93],
        ['cloud.aws.kinesis.GetRecords.Success.By.StreamName', 158],
        ['cloud.aws.rds.CPUUtilization.By.DBInstanceIdentifier', 2072],
      ]),
      byBase: new Map(),
    };
    assert.equal(matchLiveMetricByName(live, 'cloud.aws.es.cluster_statusred_maximum_by_client_id'), 'cloud.aws.es.ClusterStatus.red.By.ClientId.DomainName');
    assert.equal(matchLiveMetricByName(live, 'cloud.aws.kinesis_data_streams.get_records_success_average'), 'cloud.aws.kinesis.GetRecords.Success.By.StreamName');
    assert.equal(matchLiveMetricByName(live, 'cloud.aws.aurora.cpu_utilization_maximum_by_region'), 'cloud.aws.rds.CPUUtilization.By.DBInstanceIdentifier');
    // An alias adds a namespace; it never lets an unrelated one in.
    assert.equal(matchLiveMetricByName(live, 'cloud.aws.ec2.get_records_success'), undefined);
  });

  it('prefers the variant carrying the dimensions the classic _by_ suffix names', () => {
    // MWAA CPUUtilization by {Cluster, Environment} is the scheduler/worker CPU; by
    // {DatabaseRole, Environment} the metadata database. Prod 2026-12-15: three
    // "metadata DB writer CPU" alerts got the busier Cluster variant, lost their
    // DatabaseRole split and returned nothing (classic 2-4 series).
    const live: LiveMetricsIndex = {
      byKey: new Map([
        ['cloud.aws.mwaa.CPUUtilization.By.Cluster.Environment', 95],
        ['cloud.aws.mwaa.CPUUtilization.By.DatabaseRole.Environment', 52],
      ]),
      byBase: new Map(),
    };
    assert.equal(
      matchLiveMetricByName(live, 'cloud.aws.mwaa.cpu_utilization_by_database_role'),
      'cloud.aws.mwaa.CPUUtilization.By.DatabaseRole.Environment'
    );
    // No suffix, or one naming no variant's dimension: the busiest variant, as before.
    assert.equal(matchLiveMetricByName(live, 'cloud.aws.mwaa.cpu_utilization'), 'cloud.aws.mwaa.CPUUtilization.By.Cluster.Environment');
    assert.equal(matchLiveMetricByName(live, 'cloud.aws.mwaa.cpu_utilization_by_region'), 'cloud.aws.mwaa.CPUUtilization.By.Cluster.Environment');
    // A caller that stripped the suffix before matching passes the key it came from.
    assert.equal(
      matchLiveMetricByName(live, 'cloud.aws.mwaa.cpu_utilization', 'cloud.aws.mwaa.cpu_utilization_by_database_role'),
      'cloud.aws.mwaa.CPUUtilization.By.DatabaseRole.Environment'
    );
  });

  it('keeps the busiest variant over a finer one of the same measurement', () => {
    // ALB per-AZ variants are collected in 3 Prod accounts, the per-LB ones in 192.
    const live: LiveMetricsIndex = {
      byKey: new Map([
        ['cloud.aws.applicationelb.HTTPCode_ELB_4XX_Count.By.LoadBalancer', 1166],
        ['cloud.aws.applicationelb.HTTPCode_ELB_4XX_Count.By.AvailabilityZone.LoadBalancer', 9],
      ]),
      byBase: new Map(),
    };
    assert.equal(
      matchLiveMetricByName(live, 'cloud.aws.applicationelb.http_code_elb_4xx_count_sum_by_availability_zone'),
      'cloud.aws.applicationelb.HTTPCode_ELB_4XX_Count.By.LoadBalancer'
    );
  });
});
