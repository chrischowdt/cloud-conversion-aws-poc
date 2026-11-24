/**
 * env-id — the tenant namespace derived from a base URL. Split out of paths.ts
 * (which needs node:path / node:url) so code the release app bundles can use it.
 */

/**
 * Derive a short, filesystem-safe environment id from a tenant base URL.
 *
 *   https://abc12345.apps.dynatrace.com/        → "abc12345"
 *   https://abc12345.live.dynatrace.com         → "abc12345"
 *   https://my.managed.host/e/<uuid>            → "<uuid>"  (managed cluster)
 *
 * Falls back to a sanitized form of the whole host when no recognizable
 * env-id is present, so two distinct tenants never collide.
 */
export function envIdFromBaseUrl(baseUrl: string): string {
  let host = baseUrl.trim();
  // Strip scheme + any path/query.
  host = host.replace(/^[a-z]+:\/\//i, '');
  const slash = host.indexOf('/');
  const path = slash >= 0 ? host.slice(slash) : '';
  if (slash >= 0) host = host.slice(0, slash);
  host = host.replace(/:\d+$/, ''); // drop port

  // Managed cluster: env id lives in the `/e/<envId>` path segment.
  const managed = /\/e\/([a-z0-9-]+)/i.exec(path);
  if (managed) return sanitizeEnvId(managed[1]!);

  // SaaS: the env id is the first DNS label of *.apps|live.dynatrace.com.
  const saas = /^([a-z0-9-]+)\.(?:apps|live)\.dynatrace\.com$/i.exec(host);
  if (saas) return sanitizeEnvId(saas[1]!);

  // Anything else: use the whole host, sanitized, so it's still unique.
  return sanitizeEnvId(host || 'unknown-tenant');
}

export function sanitizeEnvId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown-tenant';
}
