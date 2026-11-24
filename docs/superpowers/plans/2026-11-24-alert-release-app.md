# Alert Release App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Command center operators release reviewed AWS alert batches on Lower from a throwaway Dynatrace app. The app holds a service user's token, approvals are synced from the sheet into the review notebooks, drift and rollback are judged from the audit log, and every action is logged as a business event that the migration lead reconciles into the sheet.

**Architecture:**
- All logic lives in `tools/src/lib` as Node-free TypeScript with injected I/O, tested with `node:test`.
- The dt-app project `apps/alert-release/` adds thin server functions, which read the connection setting, build the existing fetch clients with the token, and call that logic, plus three UI pages.
- Two CLI commands surround the app: `sync-alert-approvals` (sheet → notebooks) and `reconcile-alert-releases` (release log → sheet).

**Tech Stack:** TypeScript, Node 22.7+ (`tools/`), Node 24 + Dynatrace App Toolkit (`dt-app`), React + Strato, `@dynatrace-sdk/client-app-settings-v2`, `@dynatrace-sdk/app-environment`, `@dynatrace-sdk/react-hooks`, exceljs (CLI only).

**Spec:** `docs/superpowers/specs/2026-11-24-alert-release-app-design.md`. Read it first. Section numbers below refer to it.

## Global Constraints

- **Lower only** (`nic55601`). Nothing in this plan touches Prod.
- **No tenant write without the user's explicit OK at that step.** That covers deploying the app, `sync-alert-approvals --apply`, and every live publish or rollback. Read-only calls are fine.
- `tools/` runs on Node ≥ 22.7. Run tests with `npm test` (from `tools/`), or a single file with `node --experimental-strip-types --no-warnings=ExperimentalWarning --test <file>`. The app needs Node 24 (v24.22.3 is installed).
- **Modules the app imports must not import `node:*` or any npm package,** directly or transitively. The guard test from Task 2 enforces this; every task that adds such a module appends it to `APP_SHARED_ENTRIES`.
- **A publish changes only the query input and the event-template properties.** Everything else is written back byte-identical from the live value (`buildPublishValue`, `restoreValue`).
- **Fixed values:**
  - release log `event.provider` = `cct.alert-release`;
  - batch notebook name prefix `[MIGRATION REVIEW] AWS alerts — batch-`;
  - plan max age 30 minutes;
  - per-call deadline 100 s, under the runtime's 120 s;
  - series cap 10,000;
  - noise defaults: ratio 3 with at least 5 events, 10/day with no baseline, 25 entities, any ERROR or WARNING status.
- **Secrets:** never print or send `DT_TOKEN`. The service-user token exists only in the app's connection setting.
- **Shell:** never write regex literals through shell heredocs or `node -e`; use the Edit or Write tools.
- **Commits:**
  - end every commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`;
  - never stage `.claude/settings.json`, `tools/src/commands/migrate-stage.ts`, `account-convert.mjs`, `tools/fix-tostring.ts`, `tools/runtime-audit.mjs`;
  - no pushing.
- New user-facing docs (the operator guide) contain no customer or tenant identifiers.

## Review Focus

1. **A check that runs past the runtime limit** (a heavy 7-day grain check) returns "took too long, try again" and writes nothing. Test: Task 12.
2. **Two notebooks match one batch name, or a batch notebook is gone.** That batch shows a problem; the app never silently picks one. Test: Task 11.
3. **Two operators, or a double click, publish the same alert.** The second gets `recorded` or "changed since the check", never a second write. Test: Task 12.
4. **The release-log write fails after a successful PUT.** The result is `published` with a warning, and the batch view still shows the alert as published, because state comes from the live alert, not the log. Test: Tasks 11 and 12.
5. **The token is revoked or expired mid-batch (401/403).** The call returns `stop: true`, and the UI stops issuing calls for the batch. Test: Task 12; UI: Task 15.

---

### Task 1: Feasibility app on Lower

Settles three things before any feature work (spec "Build order" 1):
- relative path with an explicit token header, versus full URL plus allowlist;
- the business-event ingest endpoint and scope;
- reading the caller's identity, and the token user's identity.

**Files:**
- Create: `apps/alert-release/` (scaffolded), `apps/alert-release/settings/schemas/connection.schema.json` (or wherever dt-app puts app settings schemas; check with `dt-app-mcp`), `apps/alert-release/api/probe.function.ts`
- Modify: `docs/superpowers/specs/2026-11-24-alert-release-app-design.md` (append "Feasibility results")

**Interfaces:**
- Produces:
  - the connection schema id `connection`, with fields `token` (secret), `signingSecret` (secret), `environmentUrl` (text), `appUserId` (text), `ratio` (number, default 3), `minEvents` (integer, 5), `perDayNoBaseline` (integer, 10), `entities` (integer, 25);
  - the client mode decision, `full-url` or `relative-header`, recorded in the spec.

- [ ] **Step 1: Ask the user to add the app MCP server** (`claude mcp add dt-app-mcp -- cmd /c npx -y dt-app-mcp`) and restart the session. Continue with its tools available.
- [ ] **Step 2: Scaffold.** From the repo root: `mkdir apps; cd apps; npx dt-app@latest create alert-release`. Set the app id to `my.cct.alert.release`, the name to `AWS alert release`, and `environmentUrl` to `https://nic55601.apps.dynatrace.com`. Add the `connection` schema with the fields above. Declare the scopes `app-settings:objects:read`, `app-engine:functions:run` and `storage:system:read` (the probe's own audit read uses the token, so this is only a fallback).
- [ ] **Step 3: Write `api/probe.function.ts`.** It reads the connection object with `appSettingsObjectsClient.getEffectiveAppSettingsValues({ schemaIds: 'connection' })` and returns one JSON object with:
  - `caller` from `getCurrentUserDetails()` (`@dynatrace-sdk/app-environment`);
  - `tenantMatches` (`getEnvironmentUrl()` equals `environmentUrl`, trailing slashes ignored);
  - `identity`: the user `GET /platform/metadata/v1/user` returns, called twice with `Authorization: Bearer <token>`, once on the relative path and once on the full URL. Record HTTP status and user id for each. The relative call returning the caller (not the service user) means the runtime overrides the header. If that endpoint doesn't exist (404), find one that echoes the calling identity using `dt-app-mcp` or the Dynatrace docs, and note which you used.
  - `auditRead`: the full-URL DQL `fetch dt.system.events, from:-1h | filter event.kind == "AUDIT_EVENT" | limit 1` (`POST /platform/storage/query/v1/query:execute`), with status and row count;
  - `ingest`: a full-URL `POST /platform/classic/environment-api/v2/bizevents/ingest` of `[{"event.provider":"cct.alert-release","event.type":"probe","cct.tenant":"nic55601"}]`, with status and body.
  The probe never writes settings.
- [ ] **Step 4: `npm run build` and `npm run lint`** in `apps/alert-release`. Expected: both pass.
- [ ] **Step 5: Ask the user for the manual setup on Lower and wait for it:**
  - create a service user and a platform token with: `settings:objects:read`, `settings:objects:write`, `document:documents:read`, `document:documents:admin`, `storage:buckets:read`, `storage:metrics:read`, `storage:smartscape:read`, `storage:entities:read`, `storage:logs:read`, `storage:events:read`, `storage:system:read`, plus the bizevent ingest scope (try `storage:events:write`; `openpipeline:events:ingest` if the probe says 403);
  - share the batch notebooks with the service user (or rely on `document:documents:admin`);
  - OK the deploy.
- [ ] **Step 6: With the OK, `npx dt-app deploy`.** Ask the user to create the connection object (token, a random 32-byte `signingSecret`, `environmentUrl`, thresholds left at default) and to open the app and run the probe from its default page. If `identity` or `auditRead` fails with a network or allowlist error, ask the user to add the tenant's own host to `builtin:dt-javascript-runtime.allowed-outbound-connections` and re-run.
- [ ] **Step 7: Record the results** in the spec under "## Feasibility results (2026-11-…)":
  - the client mode;
  - the ingest endpoint and scope;
  - the service user's id, which the user then enters as `appUserId`;
  - whether the probe event arrives in `fetch bizevents | filter event.provider == "cct.alert-release"` (check with `cct dql`).
  **If neither mode reaches the API with the token's identity, stop and report to the user; the design depends on it.**
- [ ] **Step 8: Commit** `apps/alert-release` (minus `node_modules`, `dist`, `.dt-app`) and the spec: `git commit -m "Scaffold the alert release app with a feasibility probe"`.

### Task 2: Make the reused modules Node-free

**Files:**
- Create: `tools/src/lib/env-id.ts`, `tools/src/lib/detector-value.ts`, `tools/src/lib/detector-notebook-read.ts`, `tools/src/lib/app-shared-imports.test.ts`
- Modify: `tools/src/lib/paths.ts`, `tools/src/lib/detector-rewrite.ts`, `tools/src/lib/detector-notebook.ts`, `tools/src/lib/detector-publish.ts:13-21`

**Interfaces:**
- Produces:
  - `env-id.ts`: `envIdFromBaseUrl(baseUrl: string): string`, moved verbatim from `paths.ts`, which re-exports it.
  - `detector-value.ts`: `AnalyzerInput`, `EventTemplateChange`, `findQueryInput(inputs: AnalyzerInput[]): AnalyzerInput | undefined`, `detectorQuery(value: Record<string, unknown>): string | undefined`, moved from `detector-rewrite.ts`, which re-exports them.
  - `detector-notebook-read.ts`: `DETECTOR_MARKER_RE`, `parseReviewQuery`, `parseOriginalBlock`, `isEffectivelyEmpty`, `reviewCardId`, `ParsedReviewCard`, `parseReviewCard`, `collectReviewCards`, plus the private `STATUS_MARK`, `NOTES_MARK` and `REVIEW_TAG` constants (exported as `REVIEW_STATUS_MARK` and `REVIEW_TAG`). All are moved from `detector-notebook.ts`, which re-exports them. Every existing importer keeps working unchanged.
  - `app-shared-imports.test.ts`: `APP_SHARED_ENTRIES: string[]` (paths relative to `tools/src`), which later tasks append to.

- [ ] **Step 1: Write the failing test** `app-shared-imports.test.ts` › `modules the app imports reach no node: or package import`. It walks static imports from each entry in `APP_SHARED_ENTRIES` = `['lib/detector-publish.ts','lib/detector-binding.ts','lib/detector-notebook-read.ts','lib/detector-value.ts','lib/decision-states.ts','lib/output-lint.ts','lib/dql-command.ts','lib/env-id.ts','dynatrace/dql.ts','dynatrace/settings.ts','dynatrace/document.ts']`. For each file, collect the specifiers of lines matching `import … from '…'` and `export … from '…'`, skipping `import type` / `export type`. Follow relative specifiers recursively, with a visited set. It asserts no reachable specifier starts with `node:` and every one starts with `.`. On failure it lists `file → specifier`.
- [ ] **Step 2: Run it.** Expected: FAIL, naming `lib/detector-publish.ts → ./paths.ts → node:url` and `lib/detector-notebook-read.ts` missing.
- [ ] **Step 3: Move the code** into the three new modules as listed, add the re-exports, and repoint `detector-publish.ts` to `./env-id.ts`, `./detector-value.ts` and `./detector-notebook-read.ts`.
- [ ] **Step 4: Run the guard test, then `npm test` and `npm run typecheck`.** Expected: all pass. The guard is green, and the 1,051 existing tests are unchanged.
- [ ] **Step 5: Commit:** `git commit -m "Split the publish modules from their Node-only neighbours"`.

### Task 3: Extract the publish gates into `lib/detector-gates.ts`

**Files:**
- Create: `tools/src/lib/detector-gates.ts`, `tools/src/lib/detector-gates.test.ts`
- Modify: `tools/src/commands/migrate-promote-detectors.ts:191-283,454-638` (planOne keeps steps 1–3 and drift; gates 3–9 move out), `tools/src/lib/app-shared-imports.test.ts` (append `lib/detector-gates.ts`)

**Interfaces:**
- Produces (`detector-gates.ts`):
```ts
export const SEVEN_DAYS_MS = 7 * 864e5;
export const TWO_HOURS_MS = 2 * 36e5;
export function errText(e: unknown): string; // moved from the command
export interface GateInput {
  objectId: string;
  live: { value: Record<string, unknown>; updateToken?: string; schemaVersion?: string };
  liveQuery: string;
  approved: string; // non-empty, already checked
  override?: PublishOverride;
  alreadyRunsApproved: boolean; // the live alert already runs `approved`
  notes: string[]; // carried in front of the gate notes
}
export interface GateCtx {
  run: (query: string, windowMs: number) => Promise<DqlResult>;
  validate: (objectId: string, body: { value: Record<string, unknown>; updateToken?: string; schemaVersion?: string }) => Promise<void>;
}
export interface GateOutcome {
  result: 'ready' | 'recorded' | 'skipped';
  gate: string; // 'ready' | 'already published, recorded only' | the skip label planOne uses today
  reasons: string[];
  series?: number;
  entityColumn?: string;
  override?: PublishOverride;
  diff: { query?: { before: string; after: string }; fields: EventTemplateChange[] };
  value?: Record<string, unknown>; // when ready, and on a server-validation skip
  finalQuery?: string;
}
export async function runPublishGates(input: GateInput, ctx: GateCtx): Promise<GateOutcome>; // rethrows isAuthFailure errors
```

- [ ] **Step 1: Write the failing tests** in `detector-gates.test.ts`. Use a fake `run` returning `{ records: [...] }`, and a live value `{ analyzer: { input: [{ key: 'query', value: 'timeseries x = avg(classic)' }] }, eventTemplate: { properties: [] } }`.
  - `ready: returns the value with the approved query and validates once`: the approved query emits `dt.smartscape_source.id` and `run` returns 3 records. Expect `result === 'ready'`, `detectorQuery(value) === approved`, `validate` called once.
  - `blocking lint skips before any run`: approved has a blocking lint, such as `getNodeField(x,"tags:aws")` compared to a `"[AWS]K:v"` literal. Expect `gate === 'blocking lint'` and `run` never called.
  - `live already equal is recorded, not validated`: the live value already holds the final query. Expect `result === 'recorded'`, `validate` not called.
  - `over the cap`: `run` returns 10,001 records. Expect `gate === 'over the series cap'`.
- [ ] **Step 2: Run them.** Expected: FAIL (module not found).
- [ ] **Step 3: Move gates 3–9 verbatim** from `planOne` (lines 454–637) into `runPublishGates`, with their helpers (`columnsOf`, `clip`, `unresolvedText`, `bindingNote`, `overrideLabel`, `NO_ENTITY_GATE`, `CAP_TEXT`). `planOne` builds the `GateInput`: `alreadyRunsApproved = drift === 'already-published'`, `ctx.validate = (id, b) => ctx.settings.putObject(id, b, { validateOnly: true })`. It maps the outcome back onto `item` and `PayloadFile` exactly as today.
- [ ] **Step 4: Run** `detector-gates.test.ts`, `commands/migrate-promote-detectors.test.ts`, `commands/migrate-promote-detectors.plan.test.ts`, the guard, then `npm test` and `npm run typecheck`. Expected: all pass, with the existing planOne tests unchanged.
- [ ] **Step 5: Commit:** `git commit -m "Move the publish gates into a shared module the app can import"`.

### Task 4: "Owner change reviewed" override

**Files:**
- Modify: `tools/src/lib/decision-states.ts` (PUBLISH_OVERRIDES, new `parseOverrideCell`), `tools/src/lib/tracker-xlsx.ts:401-415` (no logic change expected), `CLAUDE.md` (alerts-sheet columns paragraph)
- Test: `tools/src/lib/decision-states.test.ts`, `tools/src/lib/tracker-xlsx.test.ts`

**Interfaces:**
- Produces:
```ts
export const PUBLISH_OVERRIDES = ['Publish per resource', 'Publish without entity', 'Owner change reviewed',
  'Owner change reviewed + Publish per resource', 'Owner change reviewed + Publish without entity'] as const;
export type PublishOverrideText = (typeof PUBLISH_OVERRIDES)[number];
export interface OverrideCell { entity?: PublishOverride; ownerChangeReviewed: boolean; text: PublishOverrideText }
export function parseOverrideCell(cell: string | undefined): OverrideCell | 'invalid' | undefined;
// parsePublishOverride(cell) now returns parseOverrideCell(cell)'s entity part
// ('invalid' stays 'invalid'; 'Owner change reviewed' alone → undefined).
```

- [ ] **Step 1: Write the failing tests:**
  - `parseOverrideCell reads all five values, case and trailing punctuation tolerated`, e.g. `'owner change reviewed + publish per resource.'` → `{ entity: 'per-resource', ownerChangeReviewed: true, text: 'Owner change reviewed + Publish per resource' }`;
  - `'Owner change reviewed'` → `{ ownerChangeReviewed: true, entity: undefined }`;
  - `parsePublishOverride('Owner change reviewed') === undefined`;
  - `parsePublishOverride('Owner change reviewed + Publish without entity') === 'without-entity'`;
  - `'Publish everything'` → `'invalid'`.
  - In `tracker-xlsx.test.ts`: `the override dropdown lists the five values and stays within Excel's 255-character list limit`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** with a `Map` keyed by lowercased text (same tolerance as `parsePublishOverride` today).
- [ ] **Step 4: `npm test`, `npm run typecheck`.** Expected: pass, including the existing promote tests.
- [ ] **Step 5: Update the CLAUDE.md alerts-sheet paragraph** with the three new dropdown values and what the CLI does with them (entity part honoured, owner part ignored; the CLI uses `--force`). **Commit:** `git commit -m "Add the Owner change reviewed override for alerts their owner changed"`.

### Task 5: Approval sync rules (`lib/approval-sync.ts`)

**Files:**
- Create: `tools/src/lib/approval-sync.ts`, `tools/src/lib/approval-sync.test.ts`
- Modify: `tools/src/lib/app-shared-imports.test.ts` (append `lib/approval-sync.ts`)

**Interfaces:**
- Consumes: `parseReviewCard`, `REVIEW_STATUS_MARK` (Task 2); `parseOverrideCell`, `PublishOverrideText` (Task 4); `canonicalDecision`, `DEFAULT_DECISION`, `READY_TO_PUBLISH`.
- Produces:
```ts
export interface SyncStamp { date: string; decision: DecisionState; override?: PublishOverrideText; ownerChangeReviewedAt?: string; queryHash: string }
export async function queryHash(query: string): Promise<string>; // first 16 hex chars of SHA-256(query.trim()), globalThis.crypto.subtle
export function formatSyncLine(s: SyncStamp): string;
export function parseSyncLine(cardMarkdown: string): SyncStamp | undefined;
export interface SheetDecision { decision?: string; override?: string; reviewer?: string }
export type CardSyncPlan =
  | { action: 'write'; markdown: string; stamp: SyncStamp; notes: string[] }
  | { action: 'unchanged' }
  | { action: 'hand-edited'; cardStatus: string }
  | { action: 'invalid-sheet'; reason: string };
export function planCardSync(cardMarkdown: string, sheet: SheetDecision | undefined, ctx: { date: string; nowIso: string; queryHash: string; force: boolean }): CardSyncPlan;
// date (YYYY-MM-DD) is the sync line's display date; nowIso stamps a new owner-change sign-off, so a later owner change the same day still blocks.
export type Approval =
  | { state: 'approved'; override?: PublishOverride; ownerChangeReviewedAt?: string; syncedAt: string }
  | { state: 'not-approved'; decision: string }
  | { state: 'not-synced'; status: string }
  | { state: 'edited-after-approval'; syncedAt: string };
export function approvalFromCard(cardMarkdown: string, tileQueryHash: string): Approval;
export function withHeaderSyncedAt(headerMarkdown: string, date: string): string;
export function headerSyncedAt(headerMarkdown: string): string | undefined;
```
- **Exact sync line** (its own line, directly after the `**Status:**` line; parts after the decision appear only when set):
  `_Synced from the tracker 2026-11-24: Ready To Publish; override Owner change reviewed + Publish per resource; owner change reviewed 2026-11-20T14:03:11.000Z; query 3f2a9c0d1e2b4a5c_`
- **Exact header line** (appended once, then replaced): `_Approvals synced from the tracker: 2026-11-24_`

- [ ] **Step 1: Write the failing tests** (cards built with `buildReviewCard` from `detector-notebook.ts`):
  - `a default card is written with the sheet decision and a sync line`: sheet `{decision:'Ready To Publish', reviewer:'Alex'}` → `write`; the new markdown's status is Ready To Publish; `parseSyncLine` round-trips; every line outside the Status and sync lines is byte-identical.
  - `a card still equal to its last sync is rewritten when the sheet changes`: Ready → sheet `Needs Review` gives `write`.
  - `a hand-edited card is left`: status typed as `Ready To Publish`, no sync line, sheet Needs Review → `hand-edited`; the same with `force: true` → `write`.
  - `unchanged when decision, override, owner date and hash all match` → `unchanged`, even on a new date.
  - `an override needs Ready and a reviewer`: Needs Review with an override → written without the override, with a note. Ready with no reviewer → the same.
  - `an invalid sheet decision or override is not written` → `invalid-sheet`.
  - `the owner-change timestamp is kept across syncs`: an existing stamp with `ownerChangeReviewedAt:'2026-11-20T14:03:11.000Z'` and ctx `nowIso` on 2026-11-24 keeps the 11-20 value. A fresh override gets `nowIso`. Removing the override drops it.
  - `approvalFromCard`: synced Ready with a matching hash → `approved` (with `override: 'per-resource'` for the combo); hash mismatch → `edited-after-approval`; no sync line → `not-synced`; status differs from the sync line → `not-synced`; synced Needs Review → `not-approved`.
  - `queryHash ignores surrounding whitespace` and `is 16 hex chars`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Line-based edits only: find the Status line by `REVIEW_STATUS_MARK`, remove any existing sync line (a line starting with `_Synced from the tracker `), and insert the new one after the Status line.
- [ ] **Step 4: Run the file, the guard, `npm test`, `npm run typecheck`.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Add the rules for syncing sheet approvals into review cards"`.

### Task 6: `sync-alert-approvals` command

**Files:**
- Create: `tools/src/commands/sync-alert-approvals.ts`, `tools/src/commands/sync-alert-approvals.test.ts`
- Modify: `tools/src/cli.ts` (help line plus a `case 'sync-alert-approvals'` next to `migrate-promote-detectors`, same flag helpers), `docs/RUNBOOK.md` (new "Sync approvals before a release day" subsection), `CLAUDE.md` (one bullet under the alert pipeline)

**Interfaces:**
- Consumes: Task 5 (`planCardSync`, `queryHash`, `withHeaderSyncedAt`); `findApprovedTile`, `parseReviewQuery`, `assertAllowedEnv`, `parseIds`; `readRows(path, ALERTS_SHEET)`; `DocumentClient.getDocumentFull/updateContent`.
- Produces:
```ts
export interface SyncApprovalsArgs { outDir: string; baseUrl: string; token: string; trackerPath: string; batches?: string[]; ids?: string[]; force: boolean; apply: boolean; allowEnv?: string; now?: Date }
export interface SyncApprovalsDeps { documents?: Pick<DocumentClient, 'getDocumentFull' | 'updateContent'>; readSheet?: (path: string) => Promise<Map<string, Record<string, string>>> }
export interface BatchSyncResult { batch: string; notebookId: string; written: number; unchanged: number; handEdited: Array<{ objectId: string; title: string; cardStatus: string; sheetDecision: string }>; invalid: Array<{ objectId: string; reason: string }>; error?: string }
export async function runSyncApprovals(args: SyncApprovalsArgs, deps?: SyncApprovalsDeps): Promise<{ batches: BatchSyncResult[]; reportPath: string }>;
```
- Batches come from `<outDir>/migration/detector-review/manifest.json`; sheet columns `decision`, `publish_override` and `reviewer`. `--force` without `--ids` throws, as in promote.
- PREPARE writes `<outDir>/migration/approval-sync/prepare/<stamp>/report.md` and `<batch>.next.json`, with no tenant write.
- APPLY:
  - `assertAllowedEnv`;
  - snapshot `<outDir>/migration/approval-sync/pre/<notebookId>.v<version>.json`;
  - `updateContent(..., { version, adminAccess: true })`;
  - re-read and require: the touched sections (`review-*` and the header `hdr-*`) equal the planned ones, every other section is byte-identical, and the section count is unchanged;
  - on HTTP 409: re-read, re-plan, retry, up to 3 attempts in all, then `error`;
  - the header date is updated whenever a batch is processed in APPLY.

- [ ] **Step 1: Write the failing tests** with a fake documents client holding one notebook (header plus two cards, one tile each) and a fake `readSheet`:
  - `prepare writes nothing to the tenant`;
  - `apply writes once and the re-read check passes`;
  - `a hand-edited card is listed and left`;
  - `a 409 is retried after a re-read` (first `updateContent` throws `DocumentApiError(409)`, the second succeeds; expect 2 calls, `written === 1`);
  - `a re-read showing another section changed is an error` (the fake returns an altered markdown section);
  - `--force without --ids throws`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `runSyncApprovals` and the CLI case. The report lists, per batch: written, unchanged, hand-edited (title, card status, sheet decision) and invalid rows.
- [ ] **Step 4: Run the file, `npm test`, `npm run typecheck`.** Expected: pass.
- [ ] **Step 5: Read-only run on Lower:** `node --env-file-if-exists=.env.local --experimental-strip-types --no-warnings=ExperimentalWarning src/cli.ts sync-alert-approvals --tracker "$DT_TRACKER_PATH"`. Expected: a report covering 44 batches with no write. Show the user the totals and the hand-edited list. **Ask for the OK before `--apply --allow-env nic55601`.** After an applied run, open one notebook and confirm a card shows the sync line.
- [ ] **Step 6: Commit** (the code and docs, not `out/`): `git commit -m "Add sync-alert-approvals: copy sheet decisions into the review notebooks"`.

### Task 7: Audit-log drift and rollback source (`lib/audit-drift.ts`)

**Files:**
- Create: `tools/src/lib/audit-drift.ts`, `tools/src/lib/audit-drift.test.ts`
- Modify: `tools/src/lib/app-shared-imports.test.ts` (append)

**Interfaces:**
- Consumes: `detectorQuery` (Task 2), `publishedPartsEqual` (`detector-publish.ts`).
- Produces:
```ts
export interface AuditEvent { timestamp: string; type: 'CREATE' | 'UPDATE' | 'DELETE' | string; userId?: string; objectId: string; before?: Record<string, unknown>; after?: Record<string, unknown> }
export function auditEventsQuery(objectIds: string[], sinceIso: string): string;
export function parseAuditRecords(records: Array<Record<string, unknown>>): AuditEvent[];
export type DriftVerdict = { drift: false } | { drift: true; at: string; by?: string };
export function ownerDrift(events: AuditEvent[], sinceIso: string, appUserId: string): DriftVerdict;
export type RollbackSource =
  | { ok: true; before: Record<string, unknown>; after: Record<string, unknown>; at: string }
  | { ok: false; reason: 'no-app-publish' | 'edited-since'; at?: string; by?: string };
export function rollbackSource(events: AuditEvent[], appUserId: string, liveValue: Record<string, unknown>): RollbackSource;
```
- **`auditEventsQuery`**: every id must match `/^[A-Za-z0-9_-]+$/` and `sinceIso` must parse as a date, otherwise it throws (no injection). The emitted query:
```
fetch dt.system.events, from:"<sinceIso>"
| filter event.kind == "AUDIT_EVENT" and event.provider == "SETTINGS"
| filter details.dt.settings.schema_id == "builtin:davis.anomaly-detectors"
| filter in(details.dt.settings.object_id, array("<id1>", "<id2>"))
| fields timestamp, event.type, user.id, oid = details.dt.settings.object_id, before = details.json_before, after = details.json_after
| sort timestamp asc
```
- **`ownerDrift`**: the latest UPDATE strictly after `sinceIso`, with `userId !== appUserId`, whose `detectorQuery(before)?.trim() !== detectorQuery(after)?.trim()`.
- **`rollbackSource`**: the latest UPDATE by `appUserId` whose queries differ. If there is none, `no-app-publish`. If `!publishedPartsEqual(liveValue, after)`, it's `edited-since`, with `at`/`by` from the latest later event.

- [ ] **Step 1: Write the failing tests:**
  - `owner query change after staging is drift, with who and when`;
  - `a threshold-only change is not drift`;
  - `the app's own publish and rollback are not drift`;
  - `changes before since are ignored`;
  - `rollback finds the app's latest publish`;
  - `rollback refuses when the owner edited after the publish`;
  - `rollback with no app publish says so`;
  - `auditEventsQuery rejects an id with a quote`;
  - `parseAuditRecords tolerates unparseable json_before` (the field becomes `undefined`, not a throw).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file, the guard, `npm test`.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Judge drift and find rollback snapshots from the audit log"`.

### Task 8: Signed plans (`lib/plan-signing.ts`)

**Files:**
- Create: `tools/src/lib/plan-signing.ts`, `tools/src/lib/plan-signing.test.ts`
- Modify: `tools/src/lib/app-shared-imports.test.ts` (append)

**Interfaces:**
- Produces:
```ts
export const PLAN_MAX_AGE_MS = 30 * 60_000;
export interface SignedPlan<T> { plan: T; issuedAt: string; signature: string }
export function canonicalJson(v: unknown): string; // object keys sorted at every depth
export async function signPlan<T>(plan: T, secret: string, now: Date): Promise<SignedPlan<T>>;
export async function verifyPlan<T>(signed: unknown, secret: string, now: Date, maxAgeMs?: number):
  Promise<{ ok: true; plan: T } | { ok: false; reason: 'malformed' | 'bad-signature' | 'expired' }>;
```
- HMAC-SHA256 over `${issuedAt}\n${canonicalJson(plan)}` with `globalThis.crypto.subtle`, hex-encoded. Verification uses `crypto.subtle.verify` (constant time). `issuedAt` more than 60 s in the future is `malformed`.

- [ ] **Step 1: Write the failing tests:**
  - `round trip verifies`;
  - `a changed value is bad-signature`;
  - `key order does not matter`;
  - `31 minutes old is expired`;
  - `the wrong secret is bad-signature`;
  - `a missing field is malformed`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file and the guard.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Sign publish plans so the app never writes a value the browser made"`.

### Task 9: Release log and business-event client

**Files:**
- Create: `tools/src/dynatrace/bizevents.ts`, `tools/src/lib/release-log.ts`, `tools/src/lib/release-log.test.ts`
- Modify: `tools/src/lib/app-shared-imports.test.ts` (append both)

**Interfaces:**
- Produces:
```ts
// dynatrace/bizevents.ts — endpoint/scope as recorded in Task 1
export class BizEventsApiError extends Error { status: number; body: string }
export class BizEventsClient {
  constructor(opts: { baseUrl: string; token: string; timeoutMs?: number });
  ingest(events: Array<Record<string, unknown>>): Promise<void>; // POST JSON array; non-2xx throws; no retry
}
// lib/release-log.ts
export const RELEASE_PROVIDER = 'cct.alert-release';
export type ReleaseAction = 'checked' | 'published' | 'recorded' | 'skipped' | 'rollback' | 'failed';
export interface ReleaseEntry { action: ReleaseAction; at: string; tenant: string; batch: string; objectId: string; title: string;
  operatorId: string; operatorName: string; reason?: string; queryHash?: string; appVersion: string }
export function toBizEvent(e: ReleaseEntry): Record<string, unknown>;
export function releaseLogQuery(opts: { sinceIso: string; batch?: string; objectIds?: string[] }): string;
export function parseReleaseRecords(records: Array<Record<string, unknown>>): ReleaseEntry[];
export interface SheetUpdate { asset_id: string; status?: 'promoted' | 'rolled-back'; decision?: 'Published' | 'Needs Review'; promoted_at?: string; reasons?: string }
export function sheetUpdatesFrom(entries: ReleaseEntry[]): SheetUpdate[];
```
- **`toBizEvent` field names:** `event.provider`, `event.type` (= action), `timestamp`, `cct.tenant`, `cct.batch`, `cct.object_id`, `cct.title`, `cct.operator.id`, `cct.operator.name`, `cct.reason`, `cct.query_hash`, `cct.app_version`.
- **`releaseLogQuery`**: `fetch bizevents, from:"<since>" | filter event.provider == "cct.alert-release"`, plus `| filter cct.batch == "<b>"` when given, plus `| filter in(cct.object_id, array(…))` when given, then `| sort timestamp asc`. The batch must match `/^batch-\d+$/`; ids are validated as in Task 7.
- **`sheetUpdatesFrom`** takes the latest decisive entry per alert:
  - `published` or `recorded` → `promoted`, `Published`, `promoted_at = at`;
  - `rollback` → `rolled-back`, `Needs Review`;
  - a latest `skipped` or `failed` → `reasons` only (`release: <reason>`);
  - `checked` is ignored.

- [ ] **Step 1: Write the failing tests:**
  - `toBizEvent and parseReleaseRecords round trip`;
  - `releaseLogQuery rejects a bad batch name`;
  - `latest decisive action wins`: published then rollback gives rolled-back; rollback then published gives promoted;
  - `a later skip does not undo a publish` (published then skipped → promoted, with reasons appended).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement both modules.** `BizEventsClient` follows `SettingsClient`'s fetch and timeout pattern.
- [ ] **Step 4: Run the file, the guard, `npm test`.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Add the alert release log and a business-event client"`.

### Task 10: Noise flags (`lib/health-flags.ts`)

**Files:**
- Create: `tools/src/lib/health-flags.ts`, `tools/src/lib/health-flags.test.ts`
- Modify: `tools/src/lib/app-shared-imports.test.ts` (append)

**Interfaces:**
- Produces:
```ts
export interface NoiseThresholds { ratio: number; minEvents: number; perDayNoBaseline: number; entities: number }
export const DEFAULT_THRESHOLDS: NoiseThresholds = { ratio: 3, minEvents: 5, perDayNoBaseline: 10, entities: 25 };
export interface AlertHealth { objectId: string; publishedAt: string; hoursSince: number; eventsSince: number; eventsBefore: number;
  entitiesSince: number; longestOpenMinutes: number; maxEventsOneEntity: number; statusProblems: Array<{ status: string; message: string; count: number }> }
export type HealthFlag = 'noisy' | 'storm' | 'errors';
export function healthFlags(h: AlertHealth, t: NoiseThresholds): HealthFlag[];
export function eventsQuery(objectIds: string[], fromIso: string, toIso: string): string;
export function statusQuery(objectIds: string[], sinceIso: string): string;
```
- **Flag rules:**
  - `noisy` when `eventsBefore > 0 && eventsSince >= minEvents && eventsSince > ratio * eventsBefore`, or when `eventsBefore === 0 && eventsSince / Math.max(1, hoursSince / 24) > perDayNoBaseline`;
  - `storm` when `entitiesSince > entities`;
  - `errors` when any status is `ERROR` or `WARNING`.
- **`eventsQuery`** emits `fetch dt.davis.events, from:"<from>", to:"<to>" | filter event.kind == "DAVIS_EVENT" and dt.settings.schema_id == "builtin:davis.anomaly-detectors" | filter in(dt.settings.object_id, array(…)) | fieldsAdd entity = coalesce(dt.smartscape_source.id, dt.source_entity), open = coalesce(event.end, now()) - event.start | summarize events = count(), entities = countDistinct(entity), longest = max(open), by:{dt.settings.object_id, entity}`. The caller rolls entities up per alert.
- **`statusQuery`** is the runbook 4d query with `from:"<since>"` and `in(dt.settings.object_id, array(…))`.
- Ids are validated as in Task 7.

- [ ] **Step 1: Write the failing tests:**
  - `3x and at least 5 is noisy`: 16 since against 5 before → noisy; 12 against 5 → not;
  - `fewer than minEvents is never noisy by ratio`: 4 against 1 → not;
  - `no baseline uses events per day, floored at one day`: 11 events in 6 hours → noisy; 9 → not; 30 in 72 hours → not;
  - `more than 25 entities is a storm`;
  - `ERROR or WARNING is errors; INFO is not`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file and the guard.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Add noise flags for released alerts"`.

### Task 11: Batch listing and per-alert state (`lib/alert-release.ts`, part 1)

**Files:**
- Create: `tools/src/lib/alert-release.ts`, `tools/src/lib/alert-release.test.ts`
- Modify: `tools/src/lib/app-shared-imports.test.ts` (append)

**Interfaces:**
- Consumes: Tasks 5, 7, 9 (`approvalFromCard`, `queryHash`, `headerSyncedAt`, `auditEventsQuery`, `parseAuditRecords`, `ownerDrift`, `releaseLogQuery`, `parseReleaseRecords`); `findApprovedTile`, `parseReviewQuery`, `detectorQuery`.
- Produces (used by Tasks 12–15):
```ts
export const BATCH_NAME_PREFIX = '[MIGRATION REVIEW] AWS alerts — batch-';
export interface ReleaseCtx {
  settings: Pick<SettingsClient, 'getObject' | 'putObject'>;
  documents: Pick<DocumentClient, 'listAllDocuments' | 'getDocumentFull'>;
  dql: (query: string, windowMs?: number) => Promise<DqlResult>; // windowMs → defaultTimeframeStart = now - windowMs
  ingest: (events: Array<Record<string, unknown>>) => Promise<void>;
  appUserId: string; signingSecret: string; tenant: string; appVersion: string; baseUrl: string;
  operator: { id: string; name: string };
  thresholds: NoiseThresholds;
  now: () => Date;
  deadlineMs?: number; // default 100_000
}
export interface BatchRef { batch: string; notebookId: string; createdTime: string; problem?: string }
export type AlertState = 'not-approved' | 'ready' | 'published' | 'rolled-back' | 'changed-by-owner' | 'missing';
export interface AlertRow { objectId: string; title: string; approval: Approval; state: AlertState; reason?: string;
  lastAction?: ReleaseEntry; settingsUrl: string; cardUrl: string }
export interface BatchView { ref: BatchRef; syncedAt?: string; alerts: AlertRow[]; inProgressBy?: { name: string; since: string } }
export async function listBatches(ctx: ReleaseCtx): Promise<BatchRef[]>;
export async function loadBatch(batch: string, ctx: ReleaseCtx): Promise<BatchView>;
```
- **`listBatches`**: `listAllDocuments({ filter: "type == 'notebook' and name startsWith '[MIGRATION REVIEW] AWS alerts — batch-'" })`, grouped by the `batch-NN` suffix. Two documents for one batch → one `BatchRef` with `problem: 'two notebooks named batch-NN'`. Sorted by batch number.
- **`loadBatch`**:
  - one `getDocumentFull`;
  - per card: the tile (`findApprovedTile`), its hash, and `approvalFromCard`;
  - live alerts via `getObject`, at most 5 at a time; 404 → `missing`;
  - one audit query and one release-log query for the batch's ids since the notebook's `createdTime`.
- **State, in order:**
  1. `missing`;
  2. `not-approved` (any non-approved approval; reason from its state);
  3. `published`, when the live query equals the approved query, or equals the query whose hash the latest `published`/`recorded` entry carries, or when the app user's latest audit UPDATE `after` has published parts equal to live;
  4. `changed-by-owner` (`ownerDrift` since `max(createdTime, ownerChangeReviewedAt)`);
  5. `rolled-back`, when the latest entry is `rollback`;
  6. otherwise `ready`.
- `inProgressBy` is set from a `published`/`checked` entry by another operator in the last 30 minutes.
- `settingsUrl` = `${baseUrl}/ui/apps/dynatrace.classic.settings/settings/builtin:davis.anomaly-detectors/<objectId>` (check the path in Task 14 against a real alert). `cardUrl` = `${baseUrl}/ui/apps/dynatrace.notebooks/notebook/<notebookId>#review-<objectId>`.

- [ ] **Step 1: Write the failing tests,** with fakes for every `ReleaseCtx` member:
  - `two notebooks with one batch name are a problem, not a pick` (Review Focus 2);
  - `states: missing, not-approved, published by approved query, published by the app's own audit write, changed-by-owner, owner sign-off clears drift up to its date, rolled-back, ready`;
  - `state comes from the live alert when the release log is empty` (a published alert with no log entries shows `published`; Review Focus 4);
  - `in progress by another operator within 30 minutes`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file, the guard, `npm test`.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "List alert batches and derive each alert's release state"`.

### Task 12: Check and publish one alert (`lib/alert-release.ts`, part 2)

**Files:**
- Modify: `tools/src/lib/alert-release.ts`, `tools/src/lib/alert-release.test.ts`

**Interfaces:**
- Consumes: `runPublishGates` (Task 3), `signPlan`/`verifyPlan` (Task 8), `toBizEvent` (Task 9), `ownerDrift` (Task 7), `isEffectivelyEmpty`, `detectorValuesEqual`, `publishedPartsEqual`, `isAuthFailure`.
- Produces:
```ts
export interface PublishPlan { objectId: string; batch: string; title: string; liveValue: Record<string, unknown>;
  value: Record<string, unknown>; schemaVersion?: string; finalQuery: string }
export type CheckResult =
  | { result: 'ready'; signed: SignedPlan<PublishPlan>; reasons: string[]; series?: number; entityColumn?: string; diff: GateOutcome['diff'] }
  | { result: 'recorded' | 'skipped'; gate: string; reasons: string[]; stop?: true };
export async function checkAlert(batch: string, objectId: string, ctx: ReleaseCtx): Promise<CheckResult>;
export type PublishResult =
  | { result: 'published' | 'recorded'; warning?: string }
  | { result: 'skipped' | 'failed'; reason: string; stop?: true };
export async function publishAlert(signed: unknown, ctx: ReleaseCtx): Promise<PublishResult>;
```
- **`checkAlert` order:**
  1. the batch notebook, the card, the tile and `approvalFromCard`; a non-approval skips with the state as the reason;
  2. live `getObject`; 404 skips with "the alert no longer exists";
  3. `isEffectivelyEmpty(approved)` skips with "empty query";
  4. `alreadyRunsApproved = liveQuery.trim() === approved.trim()`; only when false, `ownerDrift` since `max(createdTime, ownerChangeReviewedAt)`, which skips with `changed by <by> on <at>; a reviewer can sign it off ("Owner change reviewed")`;
  5. `runPublishGates`, with `run = (q, w) => ctx.dql(q, w)` and `validate = (id, b) => ctx.settings.putObject(id, b, { validateOnly: true })`;
  6. ready → `signPlan`.
  It writes one release-log entry (`checked`, `recorded` or `skipped`). The whole check races `deadlineMs`; on timeout it returns `skipped` with gate `took too long` and reason "the check took longer than the app allows; try again, or ask the migration team", and writes nothing. An auth failure returns `skipped` with `stop: true`.
- **`publishAlert` order:**
  1. `verifyPlan`; failure skips with "the check expired or was altered; check it again";
  2. re-read live; 404 skips;
  3. `!detectorValuesEqual(live.value, plan.liveValue)` → `recorded` when `publishedPartsEqual(live.value, plan.value)`, else skipped with "the alert changed since the check; check it again";
  4. `putObject` with that re-read's `updateToken`:
     - 401/403 → `failed` with `stop: true`;
     - 409/412 → skipped, "changed since the check";
     - other errors → one re-read; if it equals the plan, `published` with the warning "the write's answer was lost; confirmed by re-reading"; otherwise `failed`, "not retried";
  5. re-read; `!publishedPartsEqual(stored, plan.value)` → `failed`, "stored value differs";
  6. ingest the `published` entry (with `queryHash(finalQuery)`); an ingest failure keeps `published` with the warning "published, but the release log write failed: …".

- [ ] **Step 1: Write the failing tests:**
  - `check: not synced, edited after approval, missing alert, empty query, owner drift, sign-off clears drift, already runs the approved query skips drift, ready returns a verifiable plan, one log entry per check`;
  - `check past the deadline writes nothing` (`deadlineMs: 50`, `dql` never resolves; Review Focus 1);
  - `check stops on 401`;
  - `publish: tampered or expired plan, changed since check, already published by someone else is recorded` (Review Focus 3);
  - `409 is changed since check`;
  - `403 stops` (Review Focus 5);
  - `500 then a re-read equal to the plan is published with a warning`;
  - `500 then a different re-read is failed and not re-sent` (assert exactly one `putObject` call);
  - `stored differs is failed`;
  - `ingest failure keeps published with a warning` (Review Focus 4);
  - `the PUT carries the re-read updateToken and the plan's value only`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file, `npm test`, `npm run typecheck`.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Check and publish one alert for the release app"`.

### Task 13: Roll back one alert and alert health (`lib/alert-release.ts`, part 3)

**Files:**
- Modify: `tools/src/lib/alert-release.ts`, `tools/src/lib/alert-release.test.ts`

**Interfaces:**
- Consumes: `rollbackSource` (Task 7), `restoreValue`, `healthFlags`, `eventsQuery`, `statusQuery` (Task 10).
- Produces:
```ts
export type RollbackResult = { result: 'rolled-back'; warning?: string } | { result: 'refused' | 'failed'; reason: string; stop?: true };
export async function rollbackAlert(batch: string, objectId: string, ctx: ReleaseCtx): Promise<RollbackResult>;
export async function alertHealth(batch: string, objectId: string, ctx: ReleaseCtx): Promise<AlertHealth & { flags: HealthFlag[] }>;
```
- **`rollbackAlert`:**
  - live read, then audit events since the notebook's `createdTime`, then `rollbackSource`;
  - `no-app-publish` → refused with "no publish by this app found; the audit log can take a few minutes, so try again shortly. A CLI publish is rolled back with the CLI.";
  - `edited-since` → refused with "edited by <by> on <at> since it was published";
  - otherwise PUT `restoreValue(live.value, source.before)` with the re-read `updateToken`, re-read, and require the stored query and event properties to equal `source.before`'s;
  - ingest a `rollback` entry;
  - the same error handling and `stop` rule as publish.
- **`alertHealth`:**
  - `publishedAt` = the app user's latest audit UPDATE that changed the query;
  - `eventsSince` over `[publishedAt, now]`, `eventsBefore` over the same length before `publishedAt`;
  - status problems since `publishedAt`;
  - `flags = healthFlags(h, ctx.thresholds)`.

- [ ] **Step 1: Write the failing tests:**
  - `rollback restores the pre-publish query and event fields onto the current value and keeps a later threshold change`;
  - `rollback right after publish with no audit entry yet says to try again`;
  - `rollback refuses an owner edit since publishing`;
  - `rollback logs one entry`;
  - `health compares equal windows and flags a noisy alert`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the file, `npm test`, `npm run typecheck`.** Expected: pass.
- [ ] **Step 5: Commit:** `git commit -m "Roll back one alert and report its health for the release app"`.

### Task 14: App server functions and a read-only run on Lower

**Files:**
- Create: `apps/alert-release/api/connection.ts`, plus `list-batches.function.ts`, `load-batch.function.ts`, `check-alert.function.ts`, `publish-alert.function.ts`, `rollback-alert.function.ts` and `alert-health.function.ts` under `apps/alert-release/api/`
- Modify: `apps/alert-release/api/probe.function.ts` (delete it once these work), `apps/alert-release/tsconfig.json` (allow `.ts` extension imports from `../../tools/src`, if the build needs it)

**Interfaces:**
- Consumes: everything exported by `tools/src/lib/alert-release.ts` (Tasks 11–13), `DEFAULT_THRESHOLDS`, `SettingsClient`, `DqlClient`, `DocumentClient`, `BizEventsClient`.
- Produces: functions whose JSON input and output are exactly the lib calls:
  - `list-batches` `{}` → `BatchRef[]`;
  - `load-batch` `{ batch }` → `BatchView`;
  - `check-alert` `{ batch, objectId }` → `CheckResult`;
  - `publish-alert` `{ signed }` → `PublishResult`;
  - `rollback-alert` `{ batch, objectId }` → `RollbackResult`;
  - `alert-health` `{ batch, objectId }` → `AlertHealth & { flags }`.
- **`connection.ts`:** `loadContext(): Promise<ReleaseCtx>`.
  - It reads the connection object.
  - If `getEnvironmentUrl()` doesn't equal `environmentUrl`, it throws "this app is connected to another environment" (the tenant guard).
  - It builds the clients with `{ baseUrl: environmentUrl, token }` in the client mode recorded in Task 1. For `relative-header`, it passes the shared clients a `fetch` that rewrites the base, adding an optional `fetchImpl` to their options in this task, with tests.
  - It sets `operator` from `getCurrentUserDetails()`, `appVersion` from `getAppVersion()`, `tenant` from `envIdFromBaseUrl`, and `thresholds` from the setting, falling back to `DEFAULT_THRESHOLDS`.

- [ ] **Step 1: Write the functions.** Each is `export default async function (payload) { const ctx = await loadContext(); return <lib call>(…payload, ctx); }`, with input validation: `batch` matches `/^batch-\d+$/` and `objectId` matches `/^[A-Za-z0-9_-]+$/`, otherwise it returns `{ result: 'skipped', reason: 'bad input' }`.
- [ ] **Step 2: Run `npm run build` and `npm run lint`** in `apps/alert-release`. Expected: both pass, with the shared lib bundled from `../../tools/src` (no copy).
- [ ] **Step 3: Ask the user for the OK to deploy, then `npx dt-app deploy`.**
- [ ] **Step 4: Read-only run.** Call `list-batches`, `load-batch batch-01`, and `check-alert` for each batch-01 alert (from the app's dev console, or a temporary page button). Compare with `tools/out/nic55601/migration/detector-promote/prepare/20261117T194231Z/report.md`. Expected: the same ready/skipped split, except where:
  - the sync rule differs (unsynced cards are `not-synced`);
  - the audit log finds drift the local baseline missed.
  Explain every other difference before going on. Check one `settingsUrl` and one `cardUrl` open the right pages.
- [ ] **Step 5: Commit:** `git commit -m "Add the release app's server functions"`.

### Task 15: App pages

**Files:**
- Create: `apps/alert-release/ui/app/pages/Batches.tsx`, `ui/app/pages/Batch.tsx`, `ui/app/pages/Health.tsx`, `ui/app/useRelease.ts`
- Modify: `apps/alert-release/ui/app/App.tsx` (routes `/`, `/batch/:batch`, `/batch/:batch/health`)

**Interfaces:**
- Consumes: the Task 14 functions via `useAppFunction` / `functions.call` (`@dynatrace-sdk/react-hooks`, `@dynatrace-sdk/app-utils`).
- Produces: `useRelease.ts`:
  - `runSequential<T>(items: string[], call: (id: string) => Promise<T & { stop?: true }>, onEach: (id: string, r: T) => void): Promise<'done' | 'stopped'>` stops at the first result with `stop`;
  - unit-tested with Jest, which the dt-app template provides: `stops at the first stop result and makes no further calls`.

- [ ] **Step 1: Write the failing Jest test** for `runSequential` (Review Focus 5).
- [ ] **Step 2: Run `npm test`** in `apps/alert-release`. Expected: FAIL.
- [ ] **Step 3: Build the pages** per the spec sketch (section 2, "Pages"):
  - **Batches:** a table of `BatchRef` plus counts from `load-batch`.
  - **Batch:** the header shows "approvals as of <syncedAt>" and the in-progress banner. The alerts table has checkbox, title, approval, state with reason, and links. "Check selected" runs `runSequential` over the checked `ready` alerts and shows each result. "Publish N checked" runs `runSequential` over the alerts whose check returned `ready`, passing each `signed` plan, and is enabled only when at least one passed. After a run, reload the batch.
  - **Health:** one `alert-health` call per `published` alert via `runSequential`; a flags column; a "Roll back" button per row with a confirm dialog naming the alert.
  - Every error shows the function's `reason` text verbatim.
- [ ] **Step 4: Run `npm test`, `npm run build`, `npm run lint`.** Expected: pass. Preview with `npx dt-app dev` against Lower and click through Batches → batch-01 → Check selected (read-only). Don't press Publish.
- [ ] **Step 5: Commit:** `git commit -m "Add the release app's batch, release and health pages"`.

### Task 16: `reconcile-alert-releases` command

**Files:**
- Create: `tools/src/commands/reconcile-alert-releases.ts`, `tools/src/commands/reconcile-alert-releases.test.ts`
- Modify: `tools/src/cli.ts` (help plus a case), `CLAUDE.md`, `docs/RUNBOOK.md`

**Interfaces:**
- Consumes: `releaseLogQuery`, `parseReleaseRecords`, `sheetUpdatesFrom` (Task 9); `DqlClient`; `upsertRows(path, rows, ALERTS_SHEET)` (the existing signature; read `tracker-xlsx.ts:320` first).
- Produces:
```ts
export interface ReconcileArgs { baseUrl: string; token: string; trackerPath: string; sinceIso: string; apply: boolean }
export interface ReconcileDeps { query?: (dql: string) => Promise<DqlResult>; writeSheet?: (rows: TrackerRow[]) => Promise<void> }
export async function runReconcileReleases(args: ReconcileArgs, deps?: ReconcileDeps): Promise<{ updates: SheetUpdate[] }>;
```
- `--since` defaults to `2026-11-24`. Without `--apply` it prints the updates; with `--apply` it writes the `alerts` sheet (`status`, `decision`, `promoted_at`, `reasons`). It's idempotent.

- [ ] **Step 1: Write the failing tests:** `prepare prints and does not write`; `apply writes one row per alert with the latest decisive action`; `running twice writes the same rows`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** it, plus the CLI case (scope comment: `storage:bizevents:read`).
- [ ] **Step 4: `npm test`, `npm run typecheck`.** Expected: pass. Run it on Lower without `--apply`; expected: only the Task 1 probe event, which is ignored (type `probe`).
- [ ] **Step 5: Commit:** `git commit -m "Add reconcile-alert-releases: release log to the alerts sheet"`.

### Task 17: First live release on Lower and the operator guide

**Files:**
- Create: `docs/ALERT-RELEASE-APP.md` (operator guide; no tenant or customer identifiers)
- Modify: `CLAUDE.md` (an "Alert release app" paragraph under the notebook + anomaly-detector pipeline), `docs/superpowers/specs/2026-11-24-alert-release-app-design.md` (status: built on Lower)

- [ ] **Step 1: Ask the user for the OK and a sync run.** Get the OK to publish 3 named alerts from a batch the user picks, and have `sync-alert-approvals --apply` run that morning.
- [ ] **Step 2: Publish those 3 from the app.** Verify each: the live query is the approved one; its audit event's `user.id` equals `appUserId`; the batch view shows `published`; the release log has 3 `published` entries. **If the audit `user.id` isn't `appUserId`, stop. Drift and rollback both depend on it.**
- [ ] **Step 3: With the user's OK, roll back one of the 3.** Wait for its audit entry if the app says to try again. Verify: the live query is classic again, the threshold is unchanged, and the batch view shows `rolled-back`.
- [ ] **Step 4: Run `reconcile-alert-releases`,** prepare and then `--apply`. Expected: 2 promoted, 1 rolled-back on the alerts sheet.
- [ ] **Step 5: Write `docs/ALERT-RELEASE-APP.md`:**
  - what operators need (two permissions);
  - releasing a batch (Check, then Publish);
  - what each state means;
  - the Health page and the flags;
  - rolling back;
  - who to call.
  Also the lead's checklist: sync before a release day; reconcile after; sign off owner changes with "Owner change reviewed". Update CLAUDE.md and the spec status.
- [ ] **Step 6: `npm test`, `npm run typecheck`** (in `tools/`); `npm run build` (in the app). Expected: all pass. **Commit:** `git commit -m "Release the first alerts through the app and document it for operators"`.
