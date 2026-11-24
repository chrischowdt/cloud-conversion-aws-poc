/**
 * plan-signing — the release app never writes a value the browser made.
 *
 * `check-alert` builds the exact value a publish would write and signs it
 * (HMAC-SHA256, keyed by the signing secret in the app's connection setting,
 * which only the app's server functions can read). `publish-alert` writes only a
 * value that comes back with a valid signature, issued within the last 30
 * minutes. WebCrypto only: runs in Node 22 and in the AppEngine runtime.
 */

export const PLAN_MAX_AGE_MS = 30 * 60_000;
/** Clock skew tolerated for an issuedAt in the future. */
const FUTURE_SKEW_MS = 60_000;

export interface SignedPlan<T> {
  plan: T;
  issuedAt: string;
  signature: string;
}

/** JSON with object keys sorted at every depth, so the signature ignores key order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

const encoder = new TextEncoder();

// Return type inferred: tools/ has no DOM lib, so the CryptoKey name isn't in scope.
function keyFor(secret: string, usage: 'sign' | 'verify') {
  return globalThis.crypto.subtle.importKey('raw', new Uint8Array(encoder.encode(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

// Copied into a fresh Uint8Array: TypeScript 6's WebCrypto types (the app's
// build) refuse the encoder's Uint8Array<ArrayBufferLike> as a BufferSource.
const message = (issuedAt: string, plan: unknown) => new Uint8Array(encoder.encode(`${issuedAt}\n${canonicalJson(plan)}`));

export async function signPlan<T>(plan: T, secret: string, now: Date): Promise<SignedPlan<T>> {
  const issuedAt = now.toISOString();
  const sig = await globalThis.crypto.subtle.sign('HMAC', await keyFor(secret, 'sign'), message(issuedAt, plan));
  const signature = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { plan, issuedAt, signature };
}

export async function verifyPlan<T>(
  signed: unknown,
  secret: string,
  now: Date,
  maxAgeMs: number = PLAN_MAX_AGE_MS,
): Promise<{ ok: true; plan: T } | { ok: false; reason: 'malformed' | 'bad-signature' | 'expired' }> {
  const s = signed as Partial<SignedPlan<T>> | null;
  if (!s || typeof s !== 'object' || s.plan === undefined || typeof s.issuedAt !== 'string' || typeof s.signature !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  if (!/^[0-9a-f]{64}$/.test(s.signature)) return { ok: false, reason: 'malformed' };
  const issued = Date.parse(s.issuedAt);
  if (Number.isNaN(issued) || issued - now.getTime() > FUTURE_SKEW_MS) return { ok: false, reason: 'malformed' };
  const sigBytes = new Uint8Array(s.signature.match(/../g)!.map((h) => parseInt(h, 16)));
  const valid = await globalThis.crypto.subtle.verify('HMAC', await keyFor(secret, 'verify'), sigBytes, message(s.issuedAt, s.plan));
  if (!valid) return { ok: false, reason: 'bad-signature' };
  if (now.getTime() - issued > maxAgeMs) return { ok: false, reason: 'expired' };
  return { ok: true, plan: s.plan as T };
}
