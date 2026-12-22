import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { actorFromSetting, runPublishGates, TWO_HOURS_MS, type GateCtx, type GateInput } from './detector-gates.ts';
import { detectorQuery } from './detector-value.ts';
import { staticColumns } from './detector-publish.ts';
import { SettingsApiError } from '../dynatrace/settings.ts';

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
    const live = { ...detector(APPROVED), executionSettings: { queryOffset: 10 } };
    const { input, ctx, validated } = setup({ live });
    const out = await runPublishGates({ ...input, alreadyRunsApproved: true }, ctx);
    assert.equal(out.result, 'recorded');
    assert.equal(out.gate, 'already published, recorded only');
    assert.equal(validated.length, 0);
  });

  it('gives an AWS alert a 10-minute query offset, and says why', async () => {
    const { input, ctx } = setup();
    const out = await runPublishGates(input, ctx);
    assert.equal(out.result, 'ready', out.reasons.join(' | '));
    assert.deepEqual(out.value!.executionSettings, { queryOffset: 10 });
    assert.deepEqual(out.diff.offset, { after: 10 });
    assert.ok(out.reasons.some((r) => /waits 10 minutes for late data \(query offset; it had none\)/.test(r)), out.reasons.join(' | '));
  });

  it('an alert on the approved query missing only the offset is an offset-only update, not recorded', async () => {
    const { input, ctx, validated } = setup({ live: detector(APPROVED) });
    const out = await runPublishGates({ ...input, alreadyRunsApproved: true }, ctx);
    assert.equal(out.result, 'ready', out.reasons.join(' | '));
    assert.match(out.reasons[0]!, /^query-offset-only update/);
    assert.equal(validated.length, 1);
  });

  it('keeps a higher offset and notes nothing', async () => {
    const live = { ...detector(CLASSIC), executionSettings: { queryOffset: 15 } };
    const { input, ctx } = setup({ live });
    const out = await runPublishGates(input, ctx);
    assert.equal(out.result, 'ready', out.reasons.join(' | '));
    assert.deepEqual(out.value!.executionSettings, { queryOffset: 15 });
    assert.equal(out.diff.offset, undefined);
    assert.ok(!out.reasons.some((r) => /query offset/.test(r)));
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

// The server lets a service user save an alert only when the alert runs as a
// service user (nic55601, 2026-12-01: an alert running as a person was refused
// with this message; the same value validated with a personal admin token).
const PERSON = 'b8455c88-0000-4000-8000-000000000001';
const FALLBACK = 'e93b554a-0000-4000-8000-000000000002';
const actorRefusal = (message: string) =>
  new SettingsApiError(
    400,
    'https://env.example/api/v2/settings/objects/A-1?validateOnly=true',
    JSON.stringify({
      error: {
        code: 400,
        message: 'Validation failed for 1 Validators.',
        constraintViolations: [{ path: 'builtin:davis.anomaly-detectors/0/executionSettings/actor', message, parameterLocation: 'PAYLOAD_BODY' }],
      },
    }),
  );
const NOT_A_SERVICE_USER = 'Provided actor is not a valid service user or access is restricted';
const actorOf = (v: Record<string, unknown> | undefined) => (v?.executionSettings as { actor?: string } | undefined)?.actor;

describe('runPublishGates: an alert that runs as a person', () => {
  const runsAsPerson = () => ({ ...detector(CLASSIC), executionSettings: { actor: PERSON } });
  /** Refuse any value whose actor is `refused`; accept the rest. */
  const refusing = (refused: string[], message = NOT_A_SERVICE_USER) => {
    const seen: Array<string | undefined> = [];
    const validate: GateCtx['validate'] = async (_id, body) => {
      const actor = actorOf(body.value);
      seen.push(actor);
      if (actor && refused.includes(actor)) throw actorRefusal(message);
    };
    return { validate, seen };
  };

  it('switches to the fallback service user, validates that, and says so first', async () => {
    const { input, ctx } = setup({ live: runsAsPerson() });
    const v = refusing([PERSON]);
    const out = await runPublishGates(input, { ...ctx, validate: v.validate, fallbackActor: FALLBACK });
    assert.equal(out.result, 'ready', out.reasons.join(' | '));
    assert.equal(actorOf(out.value), FALLBACK);
    assert.equal(detectorQuery(out.value!), APPROVED);
    assert.deepEqual(v.seen, [PERSON, FALLBACK]);
    assert.match(out.reasons[0]!, new RegExp(`runs as the service user ${FALLBACK}.*instead of ${PERSON}`));
    assert.deepEqual(out.diff.actor, { before: PERSON, after: FALLBACK });
    // The live value is never modified.
    assert.equal(actorOf(input.live.value), PERSON);
  });

  it('without a fallback, skips and says why', async () => {
    const { input, ctx } = setup({ live: runsAsPerson() });
    const v = refusing([PERSON]);
    const out = await runPublishGates(input, { ...ctx, validate: v.validate });
    assert.equal(out.result, 'skipped');
    assert.equal(out.gate, 'runs as a person');
    assert.match(out.reasons[0]!, /not a service user/);
    assert.deepEqual(v.seen, [PERSON]);
  });

  it('when the fallback is refused too, skips with both answers', async () => {
    const { input, ctx } = setup({ live: runsAsPerson() });
    const v = refusing([PERSON, FALLBACK]);
    const out = await runPublishGates(input, { ...ctx, validate: v.validate, fallbackActor: FALLBACK });
    assert.equal(out.result, 'skipped');
    assert.equal(out.gate, 'server validation failed');
    assert.match(out.reasons[0]!, new RegExp(`${PERSON}.*${FALLBACK}`));
    assert.deepEqual(v.seen, [PERSON, FALLBACK]);
  });

  it('does not retry when the alert already runs as the fallback', async () => {
    const { input, ctx } = setup({ live: { ...detector(CLASSIC), executionSettings: { actor: FALLBACK } } });
    const v = refusing([FALLBACK]);
    const out = await runPublishGates(input, { ...ctx, validate: v.validate, fallbackActor: FALLBACK });
    assert.equal(out.result, 'skipped');
    assert.equal(out.gate, 'server validation failed');
    assert.deepEqual(v.seen, [FALLBACK]);
  });

  it('a missing permission is not an actor to swap: no retry', async () => {
    const { input, ctx } = setup({ live: runsAsPerson() });
    const v = refusing([PERSON], 'User has no permission to use service users');
    const out = await runPublishGates(input, { ...ctx, validate: v.validate, fallbackActor: FALLBACK });
    assert.equal(out.result, 'skipped');
    assert.equal(out.gate, 'server validation failed');
    assert.match(out.reasons[0]!, /no permission to use service users/);
    assert.deepEqual(v.seen, [PERSON]);
  });

  it('any other validation failure: no retry', async () => {
    const { input, ctx } = setup({ live: runsAsPerson() });
    const seen: unknown[] = [];
    const validate: GateCtx['validate'] = async (_id, body) => {
      seen.push(body);
      throw new SettingsApiError(400, 'u', JSON.stringify({ error: { code: 400, message: 'Validation failed', constraintViolations: [{ path: 'x/threshold', message: 'bad' }] } }));
    };
    const out = await runPublishGates(input, { ...ctx, validate, fallbackActor: FALLBACK });
    assert.equal(out.gate, 'server validation failed');
    assert.equal(seen.length, 1);
  });
});

describe('actorFromSetting', () => {
  it('takes the id, or a service user email, and nothing else', () => {
    assert.equal(actorFromSetting('e93b554a-9528-488b-bcea-bcdff6d60e9d'), 'e93b554a-9528-488b-bcea-bcdff6d60e9d');
    assert.equal(actorFromSetting(' e93b554a-9528-488b-bcea-bcdff6d60e9d@service.sso.dynatrace.com '), 'e93b554a-9528-488b-bcea-bcdff6d60e9d');
    assert.equal(actorFromSetting('E93B554A-9528-488B-BCEA-BCDFF6D60E9D@Service.SSO.Dynatrace.com'), 'e93b554a-9528-488b-bcea-bcdff6d60e9d');
    assert.equal(actorFromSetting(''), undefined);
    assert.equal(actorFromSetting(undefined), undefined);
    assert.throws(() => actorFromSetting('someone@example.com'), /service user/);
  });
});
