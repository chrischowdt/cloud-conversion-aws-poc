import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planOffset, runOffsetDetectors, type OffsetSettings } from './migrate-offset-detectors.ts';
import { SettingsApiError, type SettingsObject } from '../dynatrace/settings.ts';

const AWS = 'timeseries v = avg(cloud.aws.sqs.NumberOfMessagesReceived.By.QueueName), by:{dt.smartscape_source.id}';

function detector(query: string, executionSettings: Record<string, unknown> = { actor: 'svc-1' }): Record<string, unknown> {
  return {
    enabled: true,
    title: 'Queue backlog',
    executionSettings,
    analyzer: { name: 'StaticThreshold', input: [{ key: 'query', value: query }, { key: 'threshold', value: '5' }] },
    eventTemplate: { properties: [{ key: 'event.name', value: 'Backlog' }] },
  };
}

function fakeSettings(values: Record<string, Record<string, unknown>>, o: { putError?: unknown; storeOnError?: boolean } = {}) {
  const store = new Map(Object.entries(values).map(([id, value]) => [id, { value: structuredClone(value), version: 0 }]));
  const calls: Array<{ op: 'get' | 'put'; id: string; body?: { value: Record<string, unknown>; updateToken?: string } }> = [];
  const settings: OffsetSettings = {
    async getObject(id) {
      calls.push({ op: 'get', id });
      const s = store.get(id);
      if (!s) throw new SettingsApiError(404, `/settings/objects/${id}`, '{"error":{"code":404}}');
      return { objectId: id, value: structuredClone(s.value), updateToken: `tok-${s.version}`, schemaVersion: '1.0.16' } as SettingsObject;
    },
    async putObject(id, body) {
      calls.push({ op: 'put', id, body: structuredClone(body) });
      const s = store.get(id)!;
      if (o.putError) {
        if (o.storeOnError) store.set(id, { value: structuredClone(body.value), version: s.version + 1 });
        throw o.putError;
      }
      if (body.updateToken !== `tok-${s.version}`) throw new SettingsApiError(409, `/settings/objects/${id}`, '{"error":{"code":409}}');
      store.set(id, { value: structuredClone(body.value), version: s.version + 1 });
    },
  };
  return { settings, store, calls };
}

const base = () => ({ outDir: mkdtempSync(join(tmpdir(), 'offset-')), baseUrl: 'https://abc12345.apps.dynatrace.com', token: 't' });
const deps = (settings: OffsetSettings, lines: string[] = []) => ({ settings, now: () => new Date('2026-12-15T12:00:00Z'), log: (l: string) => lines.push(l) });
const puts = <T extends { op: string }>(calls: T[]): T[] => calls.filter((c) => c.op === 'put');

describe('planOffset', () => {
  it('sets 10 minutes on an AWS alert without an offset or with a lower one', () => {
    const none = planOffset(detector(AWS));
    assert.equal(none.action, 'set');
    assert.deepEqual(none.action === 'set' && none.value.executionSettings, { actor: 'svc-1', queryOffset: 10 });
    const low = planOffset(detector(AWS, { actor: 'svc-1', queryOffset: 3 }));
    assert.equal(low.action === 'set' && low.before, 3);
  });

  it('leaves an alert that already waits 10 minutes or more, reads no AWS metric, or has no query', () => {
    assert.deepEqual(planOffset(detector(AWS, { queryOffset: 10 })), { action: 'leave', reason: 'it already waits 10 minutes' });
    assert.deepEqual(planOffset(detector('fetch logs')), { action: 'leave', reason: 'its query reads no AWS metric' });
    assert.deepEqual(planOffset(detector('  ')), { action: 'leave', reason: 'it has no query' });
  });

  it('changes nothing but the offset', () => {
    const live = detector(AWS);
    const plan = planOffset(live);
    assert.equal(plan.action, 'set');
    const back = structuredClone(plan.action === 'set' ? plan.value : {});
    delete (back.executionSettings as { queryOffset?: number }).queryOffset;
    assert.deepEqual(back, live);
  });
});

describe('runOffsetDetectors', () => {
  it('requires --ids, and --allow-env with --apply', async () => {
    const { settings } = fakeSettings({});
    await assert.rejects(runOffsetDetectors({ ...base(), ids: [] }, deps(settings)), /--ids is required/);
    await assert.rejects(runOffsetDetectors({ ...base(), ids: ['A'], apply: true }, deps(settings)), /--allow-env/);
  });

  it('PREPARE reads and reports, writes nothing', async () => {
    const { settings, calls } = fakeSettings({ A: detector(AWS), B: detector('fetch logs') });
    const args = { ...base(), ids: ['A', 'B'] };
    const items = await runOffsetDetectors(args, deps(settings));
    assert.deepEqual(items.map((i) => i.result), ['would set', 'left']);
    assert.equal(puts(calls).length, 0);
    const [stamp] = readdirSync(join(args.outDir, 'migration', 'detector-offset', 'prepare'));
    const report = readFileSync(join(args.outDir, 'migration', 'detector-offset', 'prepare', stamp!, 'report.md'), 'utf8');
    assert.match(report, /PREPARE \(nothing written\)/);
    assert.match(report, /\| would set \| none \| 10 \|/);
  });

  it('apply: writes the offset locked to a fresh read, snapshots first, and checks the re-read', async () => {
    const { settings, store, calls } = fakeSettings({ A: detector(AWS), B: detector(AWS, { queryOffset: 15 }) });
    const args = { ...base(), ids: ['A', 'B'], apply: true, allowEnv: 'abc12345' };
    const items = await runOffsetDetectors(args, deps(settings));
    assert.deepEqual(items.map((i) => i.result), ['set', 'left']);
    assert.deepEqual(store.get('A')!.value, { ...detector(AWS), executionSettings: { actor: 'svc-1', queryOffset: 10 } });
    assert.deepEqual(store.get('B')!.value, detector(AWS, { queryOffset: 15 }));
    const writes = puts(calls);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.body!.updateToken, 'tok-0');
    const [stamp] = readdirSync(join(args.outDir, 'migration', 'detector-offset', 'apply'));
    const pre = JSON.parse(readFileSync(join(args.outDir, 'migration', 'detector-offset', 'apply', stamp!, 'pre', 'A.json'), 'utf8'));
    assert.deepEqual(pre.value, detector(AWS));
    assert.equal(existsSync(join(args.outDir, 'migration', 'detector-offset', 'apply', stamp!, 'pre', 'B.json')), false);
  });

  it('apply: an alert changed between planning and the write is skipped, not overwritten', async () => {
    const { settings, store, calls } = fakeSettings({ A: detector(AWS) });
    let reads = 0;
    const racing: OffsetSettings = {
      getObject: async (id) => {
        if (++reads === 2) store.set(id, { value: { ...detector(AWS), enabled: false }, version: 1 });
        return settings.getObject(id);
      },
      putObject: settings.putObject,
    };
    const items = await runOffsetDetectors({ ...base(), ids: ['A'], apply: true, allowEnv: 'abc12345' }, deps(racing));
    assert.equal(items[0]!.result, 'skipped');
    assert.match(items[0]!.notes[0]!, /changed between planning and the write/);
    assert.equal(puts(calls).length, 0);
  });

  it('apply: a 5xx is settled by one re-read, never re-sent', async () => {
    const err = new SettingsApiError(502, '/settings/objects/A', 'bad gateway');
    const landed = fakeSettings({ A: detector(AWS) }, { putError: err, storeOnError: true });
    const a = await runOffsetDetectors({ ...base(), ids: ['A'], apply: true, allowEnv: 'abc12345' }, deps(landed.settings));
    assert.equal(a[0]!.result, 'set');
    assert.match(a[0]!.notes[0]!, /a re-read shows it landed/);
    assert.equal(puts(landed.calls).length, 1);

    const lost = fakeSettings({ A: detector(AWS) }, { putError: err });
    const b = await runOffsetDetectors({ ...base(), ids: ['A'], apply: true, allowEnv: 'abc12345' }, deps(lost.settings));
    assert.equal(b[0]!.result, 'skipped');
    assert.match(b[0]!.notes[0]!, /did not land/);
    assert.equal(puts(lost.calls).length, 1);
  });

  it('apply: a 403 stops the run; later alerts are not attempted', async () => {
    const { settings, calls } = fakeSettings({ A: detector(AWS), B: detector(AWS) }, { putError: new SettingsApiError(403, '/x', 'forbidden') });
    await assert.rejects(runOffsetDetectors({ ...base(), ids: ['A', 'B'], apply: true, allowEnv: 'abc12345' }, deps(settings)), /stopped/);
    assert.equal(puts(calls).length, 1);
    assert.deepEqual(calls.filter((c) => c.id === 'B'), []);
  });

  it('a missing alert is skipped', async () => {
    const { settings } = fakeSettings({});
    const items = await runOffsetDetectors({ ...base(), ids: ['gone'] }, deps(settings));
    assert.equal(items[0]!.result, 'skipped');
    assert.match(items[0]!.notes[0]!, /404/);
  });
});
