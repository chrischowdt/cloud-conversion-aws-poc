/**
 * Typed calls to the release app's server functions. The logic and the types
 * live in tools/src/lib (shared with the CLI); the UI only renders and drives.
 */
import { functions } from "@dynatrace-sdk/app-utils";

import type {
  BatchRef,
  BatchView,
  CheckResult,
  PublishPlan,
  PublishResult,
  RollbackResult,
} from "../../../../tools/src/lib/alert-release.ts";
import type { AlertHealth, HealthFlag } from "../../../../tools/src/lib/health-flags.ts";
import type { SignedPlan } from "../../../../tools/src/lib/plan-signing.ts";

export type { BatchRef, BatchView, CheckResult, PublishResult, RollbackResult };
export type { AlertRow, AlertState } from "../../../../tools/src/lib/alert-release.ts";
export type HealthRow = AlertHealth & { flags: HealthFlag[] };
export type Signed = SignedPlan<PublishPlan>;

async function call<T>(name: string, data?: unknown): Promise<T> {
  const res = await functions.call(name, { data });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try {
      const body = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      message = (typeof body.error === "string" ? body.error : body.error?.message) ?? body.message ?? message;
    } catch {
      /* keep the raw text */
    }
    throw new Error(message);
  }
  return JSON.parse(text) as T;
}

export const api = {
  listBatches: () => call<BatchRef[]>("list-batches"),
  loadBatch: (batch: string) => call<BatchView | { error: string }>("load-batch", { batch }),
  checkAlert: (batch: string, objectId: string) => call<CheckResult>("check-alert", { batch, objectId }),
  publishAlert: (signed: Signed) => call<PublishResult>("publish-alert", { signed }),
  rollbackAlert: (batch: string, objectId: string) => call<RollbackResult>("rollback-alert", { batch, objectId }),
  alertHealth: (batch: string, objectId: string) => call<HealthRow | { error: string }>("alert-health", { batch, objectId }),
};

export { runSequential } from "../../../../tools/src/lib/run-sequential.ts";
