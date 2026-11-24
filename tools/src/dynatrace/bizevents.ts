/**
 * Business-event ingest (the release app's log). One POST per call, a JSON
 * array of flat events; no retry, since a re-sent ingest could log an action
 * twice. Endpoint and scope are confirmed by the release app's feasibility
 * probe (plan Task 1). Zero-dep, Web fetch only: the release app bundles it.
 */

export interface BizEventsClientOptions {
  baseUrl: string;
  token: string;
  /** Per-request timeout in ms. Default 30s. */
  timeoutMs?: number;
}

export class BizEventsApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, url: string, body: string) {
    super(`Business-event ingest ${status} ${url}: ${body.slice(0, 300)}`);
    this.name = 'BizEventsApiError';
    this.status = status;
    this.body = body;
  }
}

export const BIZEVENTS_INGEST_PATH = '/platform/classic/environment-api/v2/bizevents/ingest';

export class BizEventsClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(opts: BizEventsClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  async ingest(events: Array<Record<string, unknown>>): Promise<void> {
    const url = `${this.baseUrl}${BIZEVENTS_INGEST_PATH}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(events),
        signal: controller.signal,
      });
      if (!res.ok) throw new BizEventsApiError(res.status, url, await res.text());
    } finally {
      clearTimeout(timer);
    }
  }
}
