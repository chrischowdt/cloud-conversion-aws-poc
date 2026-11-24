/**
 * Feasibility probe (plan Task 1). Throwaway: deleted once the real functions
 * exist. Answers, on the tenant itself:
 *   - is the token from the connection setting used when sent on a relative
 *     /platform path, or does the runtime replace it with the caller's identity?
 *   - does a full-URL call with the token work (outbound allowlist)?
 *   - can the token read audit events and ingest a business event?
 * Never writes a setting. Never returns the token.
 */
import { appSettingsObjectsClient } from '@dynatrace-sdk/client-app-settings-v2';
import { getCurrentUserDetails, getEnvironmentUrl } from '@dynatrace-sdk/app-environment';

interface Connection {
  token: string;
  environmentUrl: string;
  appUserId: string;
}

interface CallResult {
  status?: number;
  body?: string;
  error?: string;
}

const BODY_SHOWN = 400;

async function loadConnection(): Promise<Connection> {
  const res = await appSettingsObjectsClient.getEffectiveAppSettingsValues({ schemaId: 'connection' });
  const value = (res.items?.[0]?.value ?? {}) as Partial<Connection>;
  if (!value.token) throw new Error('The connection setting has no token yet.');
  if (!value.environmentUrl) throw new Error('The connection setting has no environment URL yet.');
  return { token: value.token, environmentUrl: value.environmentUrl, appUserId: value.appUserId ?? '' };
}

async function call(url: string, init: RequestInit): Promise<CallResult> {
  try {
    const res = await fetch(url, init);
    const text = await res.text();
    return { status: res.status, body: text.slice(0, BODY_SHOWN) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

const trimSlash = (u: string): string => u.replace(/\/+$/, '');

export default async function (): Promise<Record<string, unknown>> {
  const conn = await loadConnection();
  const base = trimSlash(conn.environmentUrl);
  const auth = { Authorization: `Bearer ${conn.token}` };
  const json = { ...auth, 'content-type': 'application/json' };
  const caller = getCurrentUserDetails();

  const auditQuery = 'fetch dt.system.events, from:-1h | filter event.kind == "AUDIT_EVENT" | limit 1';
  const probeEvent = [
    { 'event.provider': 'cct.alert-release', 'event.type': 'probe', 'cct.operator.id': caller.id, 'cct.operator.name': caller.name },
  ];

  return {
    caller: { id: caller.id, name: caller.name },
    configuredAppUserId: conn.appUserId,
    tenantMatches: trimSlash(getEnvironmentUrl()) === base,
    identity: {
      relativeWithToken: await call('/platform/metadata/v1/user', { headers: auth }),
      fullUrlWithToken: await call(`${base}/platform/metadata/v1/user`, { headers: auth }),
    },
    auditRead: {
      relativeWithToken: await call('/platform/storage/query/v1/query:execute', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ query: auditQuery, requestTimeoutMilliseconds: 10000 }),
      }),
      fullUrlWithToken: await call(`${base}/platform/storage/query/v1/query:execute`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ query: auditQuery, requestTimeoutMilliseconds: 10000 }),
      }),
    },
    ingest: {
      fullUrlWithToken: await call(`${base}/platform/classic/environment-api/v2/bizevents/ingest`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify(probeEvent),
      }),
    },
  };
}
