# Alert release app — design

_2026-11-24. Status: approved 2026-11-24, **Lower only for now** (Prod, section 7, comes later on the user's word). Replaces the hand-over route for publishing alerts (a teammate running `migrate-promote-detectors` from a clone of this repo). The publish rules themselves are unchanged from [2026-10-29-alert-publishing-design.md](2026-10-29-alert-publishing-design.md); this document changes who runs them and where._

## Why

Reviewed alerts are ready to go live, but the people who will release them are on a command center team, possibly several groups. They don't normally make configuration changes, and they shouldn't need a clone of this repo, Node, a platform token, or the migration team's local files. Today publishing needs all four. The local files are the worst part: the drift check, the rollback snapshots and the published records live in `tools/out/<env>/migration/` on one laptop, so only one person can publish and every hand-over means zipping folders.

What an operator wants to do is simple: "I'm releasing batch 07 today." See which batches exist and which are already out. Release a batch, or a few chosen alerts from it. Get links to what changed. Come back later and check for trouble: alert storms, noisy or badly configured alerts.

The migration lead (Chris) keeps the team workbook up to date from the back end, by reconciling what the operators did.

The app is throwaway. It's uninstalled when the migration ends, and nothing the alerts depend on lives in it.

## Goals

- An operator releases one review batch, or chosen alerts from it, from a Dynatrace app in the tenant. They install nothing, hold no token, and handle no files.
- Publishing applies **the same checks and the same in-place change** as `migrate-promote-detectors`. Only the query input and event-template properties change; thresholds, window, severity, enabled state and run-as user are written back as they were.
- Operators never hold edit rights on alerts. The app makes every tenant call with a platform token kept in the app's own settings, which only the app's server functions can read in plain text.
- Per batch and per alert, the app shows: approved or not, published, skipped and why, rolled back, changed by its owner. Each alert has links to its review notebook card and its settings page.
- After a release, a health view shows per alert: events raised since publishing compared with the same length of time before, run errors and warnings, and flags for noisy alerts. Each alert has a roll-back button.
- Every action goes to a release log (business events) recording who clicked. Chris reconciles the `alerts` sheet from that log.
- Lower and Prod each get their own install, with their own token.

## Non-goals

- No query review or editing in the app. That stays in the review notebooks.
- No threshold or analyzer changes, in the app or by the publish. Operators can't disable an alert either; roll back is their only remedy for a noisy one.
- No workflow, schedule, automatic soak check or automatic rollback.
- The app never reads or writes the workbook.
- Dashboards and notebooks are out of scope, and so are classic metric events (`builtin:anomaly-detection.metric-events`).
- No polish beyond what operators need. The app is deleted at the end.

## Anti-goals (a failure even if it works)

- The app writes something other than the checked change for an approved alert. In particular, the publish call trusts a value the browser sent it.
- The token, or a way to use it for arbitrary calls, reaches an operator.
- Publishing over a change an alert's owner made after it was staged.
- Publishing an alert the workbook hasn't approved, because a notebook card says Ready when the sheet doesn't.
- Two operators releasing the same alert at once, with one overwriting the other.
- A rollback that discards an edit made after publishing.
- An app installed on Prod making changes with a Lower token, or the other way round.
- Leaving any alert dependent on the app, so that uninstalling it breaks something.

## Constraints

- **Server functions** run for at most 120 s per call, with 256 MB memory and 5 MB of input and output, and no filesystem. One alert's checks can take tens of seconds (the 7-day grain check, the 2-hour runs, `validateOnly`), so **every function handles one alert per call** and the browser drives the batch.
- **A relative `fetch("/platform/…")` from a function carries the calling user's rights**, not the token's. Calls made with the token either send it explicitly on a relative path, if the runtime honours that, or go to the tenant's full URL, which the runtime only allows for hosts on `builtin:dt-javascript-runtime.allowed-outbound-connections`. Which of the two applies is the first thing the build checks.
- **App settings secrets** come back in plain text only to the app's own server functions; everywhere else they are masked. Operators need read access on the connection object (so the function can read it on their behalf), and they see it masked.
- **The audit log covers about a year.** On Lower, anomaly-detector audit events start 2025-11-19: 1,833 creates, 3,213 updates and 306 deletes, each with the full value before and after. Events take seconds to minutes to arrive.
- Davis stops evaluating new series past 10,000 per detector (unchanged from the publish design).
- The app toolkit needs Node 24. This machine has v24.22.3.
- The migration lead deploys the app to each tenant and uninstalls it at the end.
- The publish logic is in `tools/src/lib/detector-publish.ts`, `detector-binding.ts`, `detector-notebook.ts` and `output-lint.ts`, and is mostly fs-free. The exceptions:
  - `detector-publish.ts` imports `paths.ts` (`node:url`, `node:path`);
  - `detector-notebook.ts` and `detector-rewrite.ts` import `dql-rewriter.ts`, which pulls in `recipe-lookup.ts` (`node:fs`).

  The extraction has to cut those, by injecting the dependency or bundling the data. The orchestration of one alert is inside `commands/migrate-promote-detectors.ts` (1,454 lines, mixed with file I/O), and record-keeping is in `lib/detector-promote-records.ts` (uses `node:fs`).
- Business events on Lower go to `default_bizevents`, which keeps them 400 days (checked 2026-11-24). Prod's retention is checked before the Prod install.

## Approaches considered

| Approach | Verdict |
|---|---|
| Hand over the CLI (doc written 2026-11-24) | Rejected. Each operator needs Node, a clone, a token and a zip of local files, and only one person can publish at a time. |
| Python script on operators' machines | Rejected. It means a second implementation of the riskiest code (drift, lint, entity binding, series cap, event fields), plus tokens on many laptops. |
| **Dynatrace app** | **Chosen.** Nothing to install, it runs in the tenant, and it reuses the TypeScript checks as they are. |

Within the app, whose rights the change runs under:

| Option | Verdict |
|---|---|
| The operator's own rights | Rejected. Every operator would need edit rights on anomaly detectors. |
| A workflow running as a service account | Rejected: an extra moving part. |
| **Token in the app's connection settings, used only by its server functions** | **Chosen** (user decision). Operators can use the app but can't see or reuse the token. |

Where the sheet's approvals live in the tenant:

| Option | Verdict |
|---|---|
| **A. Synced into the review notebooks' Status lines** | **Chosen** (user decision). It uses the Document API writes already proven, and the notebook shows the same status as the app. |
| B. Uploaded into the app's own storage | Rejected once the audit log removed the need to upload baselines anyway. |

Where the drift baseline and rollback snapshot come from:

| Option | Verdict |
|---|---|
| The local base payloads and `pre/` snapshots | Rejected. They exist on one machine only. |
| Uploaded to the tenant per batch | Rejected; not needed. |
| **The tenant's audit log** (`dt.system.events`, `AUDIT_EVENT`, provider `SETTINGS`, schema `builtin:davis.anomaly-detectors`) | **Chosen.** Measured on all 1,052 staged Lower alerts: the query as it stood when each batch notebook was created, rebuilt from the audit log and live values alone, matched the local baseline for 1,051. The odd one out (batch-19, *Amazon DocumentDB CPU utilization*) is a case the local file gets wrong: its owner migrated it on 10-22, a later restage took that as the "original", and today's CLI would publish over the owner's work. |

The Settings API's `/settings/history` was checked and isn't usable. It lists revision ids with who and when, names no object, holds no values, and ignores an `objectId` filter.

## The design

### 1. Approval sync (CLI, run by the migration lead before a release day)

A new command in `tools/`: `sync-alert-approvals [--batches …] [--apply --allow-env <env>]`.

- It reads each alert's `decision` and `publish_override` from the `alerts` sheet (`--tracker` / `DT_TRACKER_PATH`), the batch from `detector-review/manifest.json`, and writes both into the alert's review card in its batch notebook.
- The card gets the status on its Status line, plus one line the app reads as proof the sync wrote it: `Synced from the tracker <date>: <decision>[; override <value>]; query <hash>`. The hash is of the approved tile's query at sync time.
- **The approval covers that query only.** If the tile is edited after the sync, the app shows "edited after approval" and won't publish it until the next sync picks up the new text. That is the app's stand-in for the migration lead reading the prepare report.
- There is no expiry. An approval the sheet withdraws after a sync still shows as approved until the next sync. The mitigation is running the sync on the morning of a release day; the app shows when each batch was last synced.
- **A card is overwritten only if** it is at its default, or its Status line still equals what the last sync wrote. A card a reviewer edited by hand is left alone and listed in the report, so Chris can settle it in the sheet. `--ids … --force` overwrites listed cards.
- **The app treats an alert as approved only when** the card's Status equals its sync line and both say Ready To Publish. A hand-typed "Ready To Publish" without a matching sync line shows as "not synced" and can't be published. This keeps the sheet the only approval.
- Writes are version-locked per notebook. After each write, a re-read proves every other section is byte-identical; this is the restage's guard, reused. A version conflict, such as a reviewer saving at that moment, means re-read, re-plan, retry a few times, then report. It defaults to PREPARE; `--apply` writes.
- The time of the last sync is written into each batch notebook's header card. The app shows it as "approvals as of <date>".
- **Owner change reviewed.** A new `publish_override` choice for an alert skipped because its owner changed the query after staging. A reviewer re-checks the approved query against the owner's new version, then sets it.
  - The sync writes `owner change reviewed <timestamp>` into the sync line, with the moment the sync first saw the override. Later syncs keep that timestamp, never move it forward, so a further owner change after the sign-off still blocks.
  - The app's drift check ignores query and event-field changes up to that date.
  - Like the existing overrides, it's honoured only on a Ready To Publish row with `reviewer` filled.
  - The dropdown also gets `Owner change reviewed + Publish per resource` and `Owner change reviewed + Publish without entity`, for alerts that need both (`PUBLISH_OVERRIDES` in `lib/decision-states.ts`, and the column's validation in `lib/tracker-xlsx.ts`).

### 2. The app (`apps/alert-release/`, a new dt-app project)

**Connection setting.** An app settings schema `connection` holds:
- `token`, secret;
- `signingSecret`, secret;
- the tenant's URL;
- the service user's id, so the app can tell its own writes in the audit log;
- the noise thresholds.

Chris creates the object once per tenant and grants operators read on it.

**Server functions.** Each handles one alert, or one read, per call, and makes every tenant call with the token.

| Function | Does |
|---|---|
| `list-batches` | Finds the batch notebooks by name (`[MIGRATION REVIEW] AWS alerts — batch-NN`, Document API with admin access). Reads their cards: title, alert id, synced approval, override. Joins the release log and the live alerts into one state per alert. |
| `check-alert` | Runs the publish checks for one alert (below) and returns either a skip reason or a **plan**: the value to write, the live value it was built from, and a human summary. The plan is signed (HMAC-SHA256 with a secret kept in the connection setting) and stamped with a time. |
| `publish-alert` | Takes the signed plan and refuses it if the signature fails or it's older than 30 minutes. Re-reads the alert and skips if the alert has changed at all since the check (`detectorValuesEqual`). Then a PUT with that re-read's `updateToken`, a re-read and compare (`publishedPartsEqual`), and one release-log event. A 5xx or no answer is settled by one re-read, never re-sent. Any 401 or 403 stops the batch run. |
| `rollback-alert` | Finds the app's own latest publish in the audit log: the latest UPDATE by the app's service user that changed the query. Refuses if the live query or event fields differ from that event's `json_after` (someone edited it since), or if there is no such event. A CLI publish is rolled back with the CLI. Otherwise puts the `json_before` query input and event properties back onto the current live value (`restoreValue`), so later owner edits survive. One release-log event. |
| `health` | Per published alert in a batch: Davis events since publishing (`dt.davis.events` by `dt.settings.object_id`) against the same length of time before publishing, how many entities are affected, the longest open event, open/close flapping, and `ANOMALY_DETECTOR_STATUS_EVENT` errors and warnings since publishing (the runbook 4d query). |

**The checks in `check-alert`, in order** (from `migrate-promote-detectors`, except where marked):

1. Approved: the card's synced status is Ready To Publish, and the tile's query matches the sync line's hash (**new**: sync-line rule).
2. Live equals the approved query, or a query an earlier publish wrote (from the app or the CLI), recognised by content: **recorded** as already published, no write.
3. **Drift, from the audit log (new).** Drift means an audit UPDATE after the batch notebook's creation time, made by anyone **other than the app's own service user**, that changed the **query input**. It is judged by comparing the query in that event's `json_before` and `json_after`. That makes it a skip: "changed by <user> on <date>".
   - The app's own writes (publish, rollback) are never drift. Without that, an alert published and rolled back would read as changed by its owner forever.
   - Event-template edits are not drift. The publish rebuilds event fields from the live alert's properties, so an owner's title edit is carried over, not overwritten.
   - Threshold, enabled and other analyzer changes are not drift either, since the publish carries them over from live, as the CLI did.
   - An alert that no longer exists is skipped when it's read (HTTP 404).

   _(Amended 2026-11-24 while planning: the first version judged by content regardless of who, and counted event-field changes.)_

   Every identity other than the app's counts, including the migration team's own earlier writes. A one-off fix that changed queries after staging counts as drift. On Lower none did: 1,051 of 1,052 rebuilt baselines match. The deferred Prod per-entity-split fix would, if applied after the 11-16 Prod notebooks; those alerts would then need the "Owner change reviewed" sign-off. A sign-off on the alert means drift counts only from its sign-off date (section 1). The app gives no migrated/edited label, because that needs the rewriter's recipe index.
4. Empty or commented-out query; blocking lint.
5. The approved query runs over 2 hours.
6. Entity: `resolveBinding`'s 7-day check, then `decideEntity` with the synced override.
7. Series cap: the final query over 2 hours must stay at 10,000 series or fewer.
8. The entity column is present in the run's columns.
9. Event fields: `mapEventFields`, `withColumnAliases`, `withNodeNameColumn`.
10. The final query runs once over 2 hours, then server `validateOnly`.

**Who clicked.** Functions take the calling user's id and name from `@dynatrace-sdk/app-environment` on the server, never from the browser.

**Tenant guard.** Every function checks that the token's tenant is the app's own environment before doing anything else.

**Pages.**

```
Batches                     Batch 07 · 25 alerts · approvals as of 2026-11-24
batch-06  released 22/25    ☑ title            approval   state            links
batch-07  ready 18          ☑ BBT MSK lag      Ready      ready            card ↗ alert ↗
batch-08  in review         ☐ EAI Purge        Needs Rev  —                card ↗ alert ↗
                            ☑ CWE ES CPU       Ready      skipped: changed by owner 11-20
                            [Check selected]  [Publish 17 checked]

Health · batch-06 (published 2026-11-20)
alert          events since / before   entities   status      flag
BBT MSK lag    42 / 3                  31         ok          ⚠ noisy   [Roll back]
CWE ES CPU     0 / 0                   0          ERROR ×6    ⚠ errors  [Roll back]
```

- A banner shows when someone else has released from the same batch in the last 30 minutes ("Sam is releasing batch-07, started 10:02"). It's advisory; the real guard is the per-alert `updateToken`.
- A batch release is "Check selected", which shows each alert's result, then "Publish N checked". Only alerts that passed the check can be published.

**Noise flags** (my defaults; each is a value in the connection setting so it can be tuned without a redeploy):
- more than 3× the pre-publish event count over the same period, with at least 5 events;
- with no pre-publish baseline, more than 10 events a day;
- more than 25 entities open at once (a storm);
- any ERROR or WARNING run status since publishing.

### 3. Release log

Business events, ingested with the token. `event.provider` is `cct.alert-release`; `event.type` is one of `checked`, `published`, `recorded`, `skipped`, `rollback`, `failed`. The fields are tenant, batch, alert id, title, operator id and name, reason, app version, and a hash of the published query.

The app reads the log back by DQL for batch states and the banner. Chris reads it for reconciliation.

### 4. Reconcile (CLI, run by the migration lead)

A new command `reconcile-alert-releases` reads the release log by DQL and writes the `alerts` sheet:
- `published` or `recorded` → `status` promoted, `decision` Published, `promoted_at`;
- `rollback` → `status` rolled-back, `decision` Needs Review;
- `skipped` → `reasons`.

It's idempotent.

The log goes to the default business-event bucket (400 days on Lower); no bucket of its own. States the app shows (published, rolled back, changed by owner) are derived from the live alert and the audit log, which are authoritative. The log adds who clicked, when, and skip reasons.

### 5. Shared code, one implementation

The one-alert publish flow comes out of `commands/migrate-promote-detectors.ts` into a fetch-only module in `tools/src/lib/` with no file I/O. The app imports it, and the existing checks, directly from `tools/src/lib`, not a copy.

**The app is the only release path.** The CLI detector commands (`migrate-promote-detectors`, `-verify-`, `-rollback-`) stay in the repo and their tests keep passing, but they aren't used for releases. They don't switch to audit-log drift and don't write the release log. If the migration lead publishes from the CLI in an emergency, the app recognises it when the live query equals the approved one (check 2). Otherwise the app reads it as drift by the lead's identity, which the lead can sign off. Such an alert is rolled back with the CLI.

Nothing has been published from the CLI yet, so there are no local publish records to carry over.

### 6. Token and permissions

- **Operators:** run this app, and read the connection object.
- **The token** belongs to a service user (decision 3). The scopes are those `migrate-promote-detectors` needs: `settings:objects:read/write`, `document:documents:read` plus admin access, `storage:buckets:read`, `storage:metrics:read`, `storage:smartscape:read`, `storage:entities:read`, `storage:logs:read`, `storage:events:read`. It also needs `storage:system:read` (audit and status events) and business-event ingest; the exact scope name is checked in step 1 of the build.
- **The app declares** `app-settings:objects:read` and the outbound connection it uses, if any.

### 7. Prod

The same app is installed separately, with its own connection token, and sync and reconcile are run against the Prod workbook. Prod batches 01–10 are already staged with the same notebook naming. Before the first Prod release, the audit-log baseline measurement is repeated on Prod.

## Build order and first check

1. **Feasibility check on Lower, before any feature work.** A minimal app with the connection setting and one function that reads the secret, makes one read-only call with the token, reads one audit event, ingests one test business event, and returns the caller's identity. This settles relative path versus full URL plus allowlist, and the ingest scope. Deploying it to Lower needs the user's OK.
2. Extract the one-alert flow (section 5), with tests, and keep the CLI working.
3. `sync-alert-approvals` (PREPARE first; apply on Lower with OK).
4. The app: `list-batches`, then `check-alert` (read-only; compare its results for batch-01 with the CLI prepare report from 2026-11-17), then `publish-alert` and `rollback-alert`, then `health`.
5. `reconcile-alert-releases`.
6. A short operator guide (two pages: Batches/Release, Health/Roll back), replacing the CLI hand-over doc.

## Testing

- Unit tests for every new pure piece: the sync plan (default, last-synced, hand-edited, force), the sync-line approval rule (hash match, edited after approval), audit drift by content (query or event change versus a threshold-only change, delete), finding the rollback source by content, plan signing and expiry, health flags, and the mapping from release log to sheet.
- The app's `npm run build` and `npm run lint` pass.
- Read-only end-to-end on Lower: `check-alert` across batch-01 agrees with the CLI prepare report. The one expected difference is where the audit log sees drift the local baseline missed.
- First live publish: a handful of alerts with the user's OK, verified by re-reading the alerts and finding the audit entries; one rollback of a test alert.

## Left to the builder

The page layout and components, the exact release-log field names, the HMAC details, how the browser drives a batch (sequential with a progress list is fine), how the app imports `tools/src/lib` (a relative import outside the app folder is fine; copying is not), and the error copy.

## Decisions taken 2026-11-24 (after the builder check)

1. **Drifted alerts are unblocked by a sheet sign-off** (section 1, "Owner change reviewed").
2. **Operators can only roll back a noisy alert.** They can't disable it or change anything else.
3. **The token belongs to a service user.** Settings history and the audit log show one "migration app" identity; the release log names the operator.
4. **The migration lead installs the app on Lower and Prod,** and uninstalls it at the end.

## Open questions

None.
