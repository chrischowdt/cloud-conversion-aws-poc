# AWS alert release app — operator guide

The **AWS alert release** app moves reviewed alerts to the new AWS integration, one batch at a time. You don't edit queries or alert settings. Reviewers already approved each change, and the app makes it for you.

## What you need

- Permission to **run the app** (ask the migration team).
- Read access to the app's setting **AWS alert release: service user connection**. The migration team grants this; you never see the token it holds.

Nothing to install.

## Release a batch

1. Open the app. The first page lists every batch with its progress, from **Waiting for approval** through **Ready to release** and **In progress** to **Released**. It also shows how many alerts are published, approved but not yet out, rolled back and not approved, and the last thing someone did on the batch. Type your name or team under **Owner** and press Enter, so others can see who is looking after a batch.
2. Open a batch. Each row is one alert, with its **state**, the reason when it can't go out, and links to its review card and to the alert itself.
3. Tick the alerts marked **Ready** that you want to release (often all of them).
4. Select **Check selected**. The app runs every check on each alert, one at a time, and fills the **Check** column:
   - **Passes**: it can be published.
   - **Already published**: nothing to do.
   - Anything else says why it was held back. Leave those for the migration team.
5. Select **Publish N checked** and confirm. The **Publish** column shows each result.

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

- **Events since / before**: Davis events since the alert was published, against the same length of time just before.
- **Entities**: how many resources raised events since publishing.
- **Run status**: the detector's own errors and warnings since publishing.
- **Flags**:
  - **Noisy**: many more events than before publishing.
  - **Storm**: events from more than 25 resources.
  - **Run errors**: the detector itself failed to run.

An alert that was noisy before publishing is not a publishing problem. Compare the two event numbers.

**Roll back** puts the alert's previous query back. It changes nothing else about the alert, and it is recorded. Roll back an alert that is flooding events or keeps failing, then tell the migration team which one and why. You can't disable or edit alerts in the app.

## Who to contact

The migration team, for anything held back, any stop, and every rollback.

---

## For the migration team

- **Before a release day:** run `cct sync-alert-approvals --tracker "<workbook>"`, read the report, then add `--apply --allow-env <env-id>`. The app only sees approvals the sync wrote.
- **Owner changed an alert after review:** a reviewer checks the approved query against the owner's version and sets `publish_override` to "Owner change reviewed" (or a combination). The next sync carries it.
- **After releases:** run `cct reconcile-alert-releases --tracker "<workbook>"`, then add `--apply`, to bring the release log onto the alerts sheet.
- **Setup per environment:**
  1. Install the app.
  2. In Settings, find **AWS alert release: service user connection** and add its one entry: the service user's platform token, a 32+ character signing secret, the environment URL, the service user's id, and the thresholds.
  3. Grant operators read on the connection object and permission to run the app.
- **At the end of the migration:** uninstall the app. Nothing the alerts depend on lives in it. The release log stays in business events.
