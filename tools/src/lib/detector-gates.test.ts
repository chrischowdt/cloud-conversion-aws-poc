import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runPublishGates, TWO_HOURS_MS, type GateCtx, type GateInput } from './detector-gates.ts';
import { detectorQuery } from './detector-value.ts';
import { staticColumns } from './detector-publish.ts';

// The publish checks after drift: lint, the 2-hour run, the entity, the series
// cap, the columns, the event fields, and the server's validateOnly. Shared by
// the CLI's planOne and the release app; the CLI's own plan tests still cover
// the full order through planOne.

const CLASSIC = 'timeseries v = avg(cloud.aws.sqs.messages_visible), by:{dt.entity.custom_device}';
const APPROVED = 'timeseries v = avg(cloud.aws.sqs.ApproximateNumberOfMessagesVisible.By.QueueName), by:{dt.smartscape_source.id}';

type Prop = { key: string; value: string };
const PROPS: Prop[] = [{ key: 'event.name', value: 'Backlog' }, { key: 'dt.smartscape_source.id', value: '{dt.smartscape_source.id}' }];

function detector(query: string, props: Prop[] = PROPS): Record<string, unknown> {
  return {
    enabled: true,
    title: 'Queue backlog',
    analyzer: { name: 'StaticThreshold', input: [{ key: 'query', value: query }, { key: 'threshold', value: '100' }] },
    eventTemplate: { properties: props },
  };
}

/** Three rows holding every column the query text names. */
const textRows = (q: string): Record<string, unknown>[] =>
  Array.from({ length: 3 }, () => Object.fromEntries([...staticColumns(q)].map((c) => [c, 'x'])));

function setup(o: { approved?: string; live?: Record<string, unknown>; rows?: (q: string, w: number) => Record<string, unknown>[] } = {}) {
  const live = o.live ?? detector(CLASSIC);
  const input: GateInput = {
    objectId: 'A-1',
    live: { value: live, updateToken: 'tok-0', schemaVersion: '1.2.3' },
    liveQuery: detectorQuery(live)!,
    approved: o.approved ?? APPROVED,
    alreadyRunsApproved: false,
    notes: [],
  };
  const ran: Array<{ query: string; windowMs: number }> = [];
  const validated: unknown[] = [];
  const ctx: GateCtx = {
    run: async (query, windowMs) => {
      ran.push({ query, windowMs });
      return { records: (o.rows ?? textRows)(query, windowMs) };
    },
    validate: async (_id, body) => {
      validated.push(body);
    },
  };
  return { input, ctx, ran, validated };
}

describe('runPublishGates', () => {
  it('ready: returns the value with the approved query and validates once', async () => {
    const { input, ctx, validated } = setup();
    const out = await runPublishGates(input, ctx);
    assert.equal(out.result, 'ready', out.reasons.join(' | '));
    assert.equal(out.gate, 'ready');
    assert.equal(detectorQuery(out.value!), APPROVED);
    assert.equal(out.entityColumn, 'dt.smartscape_source.id');
    assert.equal(out.series, 3);
    assert.equal(validated.length, 1);
  });

  it('blocking lint skips before any run', async () => {
    const approved = 'timeseries v=avg(`cloud.aws.emr_ec2.HDFSUtilization.By.JobFlowId`), by:{dt.smartscape.aws_emr_cluster}';
    const { input, ctx, ran, validated } = setup({ approved });
    const out = await runPublishGates(input, ctx);
    assert.equal(out.result, 'skipped');
    assert.equal(out.gate, 'blocking lint');
    assert.match(out.reasons[0]!, /emr-ec2-namespace/);
    assert.deepEqual(ran, []);
    assert.equal(validated.length, 0);
  });

  it('live already equal is recorded, not validated', async () => {
    const { input, ctx, validated } = setup({ live: detector(APPROVED) });
    const out = await runPublishGates({ ...input, alreadyRunsApproved: true }, ctx);
    assert.equal(out.result, 'recorded');
    assert.equal(out.gate, 'already published, recorded only');
    assert.equal(validated.length, 0);
  });

  it('over the cap', async () => {
    const many = Array.from({ length: 10_001 }, () => ({}));
    const { input, ctx } = setup({ rows: (q, w) => (w === TWO_HOURS_MS ? many : textRows(q)) });
    const out = await runPublishGates(input, ctx);
    assert.equal(out.result, 'skipped');
    assert.equal(out.gate, 'over the series cap');
    assert.equal(out.series, 10_001);
  });
});
