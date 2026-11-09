import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canonicalArn, loadEntityArns } from './entity-arns.ts';

describe('canonicalArn', () => {
  it('spells a classic RDS DB instance ARN the way the new series do', () => {
    assert.equal(canonicalArn('arn:aws:rds:us-east-1:111122223333:db/orders-aurora-master-qa'), 'arn:aws:rds:us-east-1:111122223333:db:orders-aurora-master-qa');
  });

  it('leaves every other ARN as it is', () => {
    for (const arn of [
      'arn:aws:rds:us-east-1:111122223333:db:orders-aurora-master-qa',
      'arn:aws:rds:us-east-1:111122223333:cluster:orders-auroracluster-qa',
      'arn:aws:es:us-east-2:111122223333:domain/logging-stg',
      'arn:aws:elasticloadbalancing:us-east-1:111122223333:loadbalancer/app/web/0123456789abcdef',
      'arn:aws:ecs:us-east-1:111122223333:cluster/db/orders',
    ]) assert.equal(canonicalArn(arn), arn);
  });
});

describe('loadEntityArns', () => {
  it('loads the colon form for a classic db/ ARN', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'entity-arns-'));
    const path = join(dir, 'entity-arns.json');
    await writeFile(path, JSON.stringify({ entities: {
      'CUSTOM_DEVICE-0000000000000001': { arn: 'arn:aws:rds:us-east-2:111122223333:db/orders-replica-stg', name: 'orders-replica-stg', type: 'custom_device' },
      'CUSTOM_DEVICE-0000000000000002': { arn: null, type: 'custom_device', missing: 'not-found' },
    } }));
    const idx = await loadEntityArns(path);
    assert.equal(idx.get('CUSTOM_DEVICE-0000000000000001')?.arn, 'arn:aws:rds:us-east-2:111122223333:db:orders-replica-stg');
    assert.equal(idx.get('CUSTOM_DEVICE-0000000000000002')?.arn, null);
  });
});
