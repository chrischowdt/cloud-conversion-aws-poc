/**
 * The release functions' shared setup: read the connection setting ("AWS alert release: service user connection")
 * (secrets come back in plain text only here, in the app's own functions),
 * refuse to run against another environment, and build the tenant clients
 * with the service user's token. The logic itself is tools/src/lib, imported
 * as it is (no copy).
 */
import { appSettingsObjectsClient } from '@dynatrace-sdk/client-app-settings-v2';
import { getAppVersion, getCurrentUserDetails, getEnvironmentUrl } from '@dynatrace-sdk/app-environment';

import type { ReleaseCtx } from '../../../tools/src/lib/alert-release.ts';
import { DEFAULT_THRESHOLDS } from '../../../tools/src/lib/health-flags.ts';
import { envIdFromBaseUrl } from '../../../tools/src/lib/env-id.ts';
import { DAVIS_SERIES_CAP } from '../../../tools/src/lib/detector-binding.ts';
import { actorFromSetting } from '../../../tools/src/lib/detector-gates.ts';
import { SettingsClient } from '../../../tools/src/dynatrace/settings.ts';
import { DqlClient } from '../../../tools/src/dynatrace/dql.ts';
import { DocumentClient } from '../../../tools/src/dynatrace/document.ts';
import { BizEventsClient } from '../../../tools/src/dynatrace/bizevents.ts';

export interface Connection {
  token: string;
  signingSecret: string;
  environmentUrl: string;
  appUserId: string;
  ratio: number;
  minEvents: number;
  perDayNoBaseline: number;
  entities: number;
  /** The service user an alert that runs as a person is published to run as; unset, such alerts are skipped. */
  fallbackActor?: string;
}

const trimSlash = (u: string): string => u.replace(/\/+$/, '');

export async function loadConnection(): Promise<Connection> {
  const res = await appSettingsObjectsClient.getEffectiveAppSettingsValues({ schemaId: 'connection' });
  const v = (res.items?.[0]?.value ?? {}) as Partial<Connection>;
  const missing = (['token', 'signingSecret', 'environmentUrl', 'appUserId'] as const).filter((k) => !v[k]);
  if (missing.length) throw new Error(`The app's service user connection setting is missing: ${missing.join(', ')}. Ask the migration team.`);
  let fallbackActor: string | undefined;
  try {
    fallbackActor = actorFromSetting(v.fallbackActor);
  } catch (e) {
    throw new Error(`The app's service user connection setting has a bad "Run as, for an alert that runs as a person": ${(e as Error).message}. Ask the migration team.`, { cause: e });
  }
  return {
    ...(fallbackActor ? { fallbackActor } : {}),
    token: v.token!,
    signingSecret: v.signingSecret!,
    environmentUrl: trimSlash(v.environmentUrl!),
    appUserId: v.appUserId!,
    ratio: v.ratio ?? DEFAULT_THRESHOLDS.ratio,
    minEvents: v.minEvents ?? DEFAULT_THRESHOLDS.minEvents,
    perDayNoBaseline: v.perDayNoBaseline ?? DEFAULT_THRESHOLDS.perDayNoBaseline,
    entities: v.entities ?? DEFAULT_THRESHOLDS.entities,
  };
}

export async function loadContext(): Promise<ReleaseCtx> {
  const c = await loadConnection();
  if (trimSlash(getEnvironmentUrl()) !== c.environmentUrl) {
    throw new Error('This app is connected to another environment (its service user connection setting names a different URL). Ask the migration team.');
  }
  const user = getCurrentUserDetails();
  const dql = new DqlClient({ baseUrl: c.environmentUrl, token: c.token, pollBudgetMs: 90_000 });
  const bizevents = new BizEventsClient({ baseUrl: c.environmentUrl, token: c.token });
  return {
    settings: new SettingsClient({ baseUrl: c.environmentUrl, token: c.token, timeoutMs: 30_000 }),
    documents: new DocumentClient({ baseUrl: c.environmentUrl, token: c.token }),
    dql: (query, windowMs) => {
      const end = new Date();
      return dql.query({
        query,
        ...(windowMs ? { defaultTimeframeStart: new Date(end.getTime() - windowMs).toISOString(), defaultTimeframeEnd: end.toISOString() } : {}),
        // One past the cap is enough to know a split is too big for Davis.
        maxResultRecords: DAVIS_SERIES_CAP + 1,
        fetchTimeoutSeconds: 90,
        // The server answers as soon as the query is done (up to 10 s) instead of after the first 1 s poll wait.
        requestTimeoutMilliseconds: 10_000,
      });
    },
    ingest: (events) => bizevents.ingest(events),
    appUserId: c.appUserId,
    signingSecret: c.signingSecret,
    tenant: envIdFromBaseUrl(c.environmentUrl),
    appVersion: getAppVersion(),
    baseUrl: c.environmentUrl,
    operator: { id: user.id, name: user.name },
    thresholds: { ratio: c.ratio, minEvents: c.minEvents, perDayNoBaseline: c.perDayNoBaseline, entities: c.entities },
    now: () => new Date(),
    ...(c.fallbackActor ? { fallbackActor: c.fallbackActor } : {}),
  };
}

const BATCH_RE = /^batch-\d+$/;
const OBJECT_ID_RE = /^[A-Za-z0-9_-]+$/;

/** The `{ batch, objectId }` a function was called with, or undefined when either is malformed. */
export function batchAndId(payload: unknown): { batch: string; objectId: string } | undefined {
  const p = (payload ?? {}) as { batch?: unknown; objectId?: unknown };
  if (typeof p.batch !== 'string' || !BATCH_RE.test(p.batch)) return undefined;
  if (typeof p.objectId !== 'string' || !OBJECT_ID_RE.test(p.objectId)) return undefined;
  return { batch: p.batch, objectId: p.objectId };
}

export function batchOf(payload: unknown): string | undefined {
  const b = (payload ?? {}) as { batch?: unknown };
  return typeof b.batch === 'string' && BATCH_RE.test(b.batch) ? b.batch : undefined;
}
