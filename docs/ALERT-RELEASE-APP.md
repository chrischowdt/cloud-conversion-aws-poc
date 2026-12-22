# AWS alert release app — operator guide

The **AWS alert release** app moves reviewed alerts to the new AWS integration, one batch at a time. You don't edit queries or alert settings. Reviewers already approved each change, and the app makes it for you.

## What you need

- Permission to **run the app** (ask the migration team).
- Read access to the app's setting **AWS alert release: service user connection**. The migration team grants this; you never see the token it holds.

Nothing to install.

## Release a batch

1. Open the app. The first page lists every batch with its progress, from **Waiting for approval** through **Ready to release** and **In progress** to **Released**. It also shows how many alerts are published, approved but not yet out, rolled back and not approved, and the last thing someone did on the batch. Type your name or team under **Owner** and press Enter, so others can see who is looking after a batch.
2. Open a batch. Each row is one alert: its name with links to its review card and to the alert itself, its **state** with the reason under it when it can't go out, and the **reviewer notes** from the migration workbook.
3. Tick the alerts marked **Ready** that you want to release (often all of them).
4. Select **Check selected**. The app runs every check on each alert, four alerts at a time, and fills the **Check and publish** column with a coloured verdict and what the check found under it:
   - **Passes** (green): it can be published. If it says **runs as the service user … from now on**, the alert ran as a person. Dynatrace won't let the app save an alert that runs as a person, so publishing switches it to the migration team's service user. That's expected.
   - **waits 10 minutes for late data** is expected too. Data from the new AWS integration reaches Dynatrace about 5 minutes later than classic data did, so publishing makes the alert look at data 10 minutes old (its query offset). Without it, an alert that fires on a few bad minutes never sees them. A rollback takes it away again.
   - **Already published** (grey): nothing to do.
   - **Does not pass** (red): the line under it says why it was held back. Leave those for the migration team.
   - **Not checked** (amber): the check ran out of time. Check it again.
   - **Check failed** or **Stopped** (red): the app couldn't check it. Tell the migration team.
5. Select **Publish N selected** and confirm. It publishes only the alerts that are ticked and passed their check. When some ticked alerts haven't passed, the button says **Publish N of M selected**. The result shows in bold under the check, and a banner says when the run is finished and how many were published. Each published alert shows as **Published** straight away. The Batches list and the Health page take a few minutes to catch up, because they read the logs, and Grail returns new log entries only after a short delay.
6. Select **Watch on Health**, next to Publish, and come back to it later (see [After releasing](#after-releasing-the-health-page)).

A check is good for 30 minutes. After that, check again before publishing.

If a yellow banner says someone else is releasing the same batch, agree with them who goes on. The app never lets two people overwrite each other's change, but it saves duplicated work.

If the run stops with **"the app's token was refused"**, stop and tell the migration team.

## What the states mean

| State | Meaning | What you do |
|---|---|---|
| Ready | Approved, and nothing has changed since the review | Check and publish it |
| Published | Already live on the new integration | Watch it on the Health page |
| Not approved | The reviewers haven't approved it, or the query was edited after approval | Nothing; the migration team follows up |
| Changed by owner | The alert's owner changed it after it was reviewed | Nothing; a reviewer has to sign the change off first |
| Rolled back | It was published and then rolled back | Nothing, unless the migration team asks |
| Alert gone | The alert no longer exists | Nothing |

## After releasing: the Health page

Open a batch's **Health** page some hours after releasing it, and again the next day. For each published alert it shows:

- **Alert**: its name, when it was published and how many hours ago, and a link to the alert.
- **Alerts raised, Before and After**: the alerts it raised since it was published (After), against the same length of time just before (Before). Under each number are the dates it covers.
- **Affected entities**: how many resources the alerts since publishing were on.
- **Run status**: the detector's own failures and warnings, only when they keep coming back: at least 10 failed (or warned) runs in the last 24 hours (or since publishing, if that's shorter). An alert runs every minute, about 1,440 times a day. Fewer failures are left out, because nearly all of them are the whole environment being busy for a moment (concurrent query limit, a 10-second timeout), not the alert. Hover **ok** to see how many were left out.
- **Flags**, shown above the run status:
  - **Noisy**: many more alerts than before publishing.
  - **Storm**: alerts on more than 25 resources.
  - **Run errors**: the detector keeps failing to run.
  - **Run warnings**: the detector keeps warning, for example that part of its data is unmonitored.
- **Reviewer notes**: what the reviewer wrote in the migration workbook, for example what they changed.

An alert that was noisy before publishing is not a publishing problem. Compare Before with After.

**Roll back** puts the alert's previous query back. It changes nothing else about the alert, and it is recorded. An alert that publishing switched to the service user stays on it after a rollback. Roll back an alert that is flooding events or keeps failing, then tell the migration team which one and why. You can't disable or edit alerts in the app.

## Who to contact

The migration team, for anything held back, any stop, and every rollback.

---

## For the migration team

- **Before a release day:** run `cct sync-alert-approvals --tracker "<workbook>"`, read the report, then add `--apply --allow-env <env-id>`. The app only sees approvals the sync wrote. The sync also copies each row's `notes` onto its card (a `**Tracker notes:**` line), which is where the app reads reviewer notes; re-run it after notes change.
- **Owner changed an alert after review:** a reviewer checks the approved query against the owner's version and sets `publish_override` to "Owner change reviewed" (or a combination). The next sync carries it.
- **After releases:** run `cct reconcile-alert-releases --tracker "<workbook>"`, then add `--apply`, to bring the release log onto the alerts sheet.
- **Setup per environment:**
  1. Install the app.
  2. Give the app's service user the permissions in [The service user's token](#the-service-users-token), both in its group's policy and in its platform token's scopes.
  3. In Settings, find **AWS alert release: service user connection** and add its one entry: the service user's platform token, a 32+ character signing secret, the environment URL, the service user's id, the thresholds, and **Run as, for an alert that runs as a person**. That last one is a service user that already runs alerts in the environment, by its id or its email (Lower: `e93b554a-9528-488b-bcea-bcdff6d60e9d@service.sso.dynatrace.com`, which runs 525 alerts there). Left empty, every alert that runs as a person is held back at the check.
  4. Grant operators read on the connection object and permission to run the app. The object is private to whoever saved it, so without the grant every other user sees "The app's service user connection setting is missing: token, signingSecret, environmentUrl, appUserId". Share it with the review group (`DT_SHARE_GROUP_ID`): `POST /platform/classic/environment-api/v2/settings/objects/<objectId>/permissions` with `{"accessor":{"type":"group","id":"<group id>"},"permissions":["r"]}`, as the object's owner. The token and signing secret stay masked outside the app's own functions. Lower: granted to the review group 2026-12-18.
- **At the end of the migration:** uninstall the app. Nothing the alerts depend on lives in it. The release log stays in business events.

### The service user's token

Apart from reading the connection setting that holds it, every call the app makes to the environment (alerts, review notebooks, queries, the release log) uses this token, never the operator's own access. The operator's name is only recorded in the release log. A platform token can do only what both its scopes and its service user's policies allow, so each permission below must be in both.

The token on Lower (nic55601), created 2026-12-01:

| Scope | What the app uses it for |
|---|---|
| `settings:objects:read` | Read each alert before a check and before a publish. |
| `settings:objects:write` | Publish an alert or roll it back. The check runs the same save with `validateOnly`, which stores nothing, so the check needs it too. |
| `iam:service-users:use` | Save an alert at all. The server checks the user an alert runs as (its `executionSettings.actor`) on every save, even when it is unchanged. Without this permission every check fails with "User has no permission to use service users". With it, the app can save an alert that runs as a service user, but never one that runs as a person: that fails with "Provided actor is not a valid service user or access is restricted". The check then switches the alert to the connection setting's **Run as** service user, and validates that. On Lower 855 of 1,699 alerts run as one of 37 people. The policy statement must cover every service user the alerts run as, the Run as one included, so leave it without a `WHERE iam:service-user-email` condition, or list them all. A personal admin token has this through the admin policy and can save an alert whatever it runs as, which is why the CLI never hit any of this. |
| `document:documents:read`, `document:documents:admin` | Read the batch review notebooks, which are shared with one access group rather than with the service user. |
| `storage:system:read` | The audit log: owner changes since staging (batch page, check, rollback, Health page) and the alert's status on the Health page. |
| `storage:bizevents:read` | Read the release log: what's released, and batch owners (batch page, batch list). |
| `storage:events:write` | Write the release log, as business events. Confirmed with this token on its first check. |
| `storage:events:read` | Davis events on the Health page. |
| `storage:buckets:read`, `storage:metrics:read`, `storage:logs:read`, `storage:spans:read`, `storage:entities:read`, `storage:smartscape:read`, `storage:files:read` | Run each alert's approved query over the last 2 hours and the 7-day entity check. Alerts read metrics, logs, entities and Smartscape nodes, and may use lookup files. |
| `settings:schemas:read` | The Anomaly Detection docs list it as a prerequisite for saving alerts. The app never calls the schema API itself. |
| `document:documents:write`, `settings:objects:admin` | Not used by the app's current code: it writes no document, and it never asks Settings for admin access. They can be dropped. |
