import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { Button } from "@dynatrace/strato-components/buttons";
import { Chip, MessageContainer } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Modal } from "@dynatrace/strato-components/overlays";
import { DataTable, type DataTableColumnDef } from "@dynatrace/strato-components/tables";
import { ExternalLink, Heading, Paragraph, Strong, Text } from "@dynatrace/strato-components/typography";

import { Loading } from "../components/Loading";
import {
  api,
  checkVerdict,
  publishRunSummary,
  runLimited,
  runSequential,
  TOKEN_REFUSED,
  withSessionPublishes,
  type AlertRow,
  type AlertState,
  type BatchView,
  type CheckResult,
  type PublishResult,
  type PublishRunSummary,
} from "../release-api";

type Outcome<T> = T | { error: string };

/**
 * Checks run this many at a time: each one spends most of its time waiting on
 * its own queries, all made with the one service user's token. Publishing
 * stays one at a time, so a refused token stops it before the next write.
 */
const CHECK_CONCURRENCY = 4;

const without = (rec: Record<string, boolean>, id: string): Record<string, boolean> => {
  const next = { ...rec };
  delete next[id];
  return next;
};

const STATE_LABEL: Record<AlertState, { text: string; color: "neutral" | "primary" | "success" | "warning" | "critical" }> = {
  ready: { text: "Ready", color: "primary" },
  published: { text: "Published", color: "success" },
  "not-approved": { text: "Not approved", color: "neutral" },
  "changed-by-owner": { text: "Changed by owner", color: "warning" },
  "rolled-back": { text: "Rolled back", color: "warning" },
  missing: { text: "Alert gone", color: "critical" },
};

/** The check's verdict as a coloured chip, then every line it gave. */
function CheckOutcome({ r }: { r: Outcome<CheckResult> | undefined }): React.ReactElement | null {
  const v = checkVerdict(r);
  if (!v) return null;
  return (
    <Flex flexDirection="column" gap={4} alignItems="flex-start">
      <Chip color={v.color}>{v.label}</Chip>
      {v.detail.map((line, i) => (
        <Text key={i}>{line}</Text>
      ))}
    </Flex>
  );
}

/** The check as text, for the table's search and download. */
function checkText(r: Outcome<CheckResult> | undefined): string {
  const v = checkVerdict(r);
  return v ? [v.label, ...v.detail].join(" · ") : "";
}

/** Long reasons wrap instead of being cut off. */
const LINE_WRAP = { title: true, state: true, notes: true, result: true };

function publishText(r: Outcome<PublishResult> | undefined): string {
  if (!r) return "";
  if ("error" in r) return `Error: ${r.error}`;
  if ("reason" in r) return `${r.result === "failed" ? "Failed" : "Skipped"}: ${r.reason}`;
  return `${r.result === "published" ? "Published" : "Already published"}${r.warning ? ` (${r.warning})` : ""}`;
}

/** One batch: approvals, states, links; check the selected ready alerts, then publish the ones that passed. */
export const Batch = () => {
  const { batch = "" } = useParams();
  const navigate = useNavigate();
  const [view, setView] = useState<BatchView | undefined>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [checks, setChecks] = useState<Record<string, Outcome<CheckResult>>>({});
  const [publishes, setPublishes] = useState<Record<string, Outcome<PublishResult>>>({});
  const [running, setRunning] = useState<"" | "check" | "publish">("");
  // The current run's alerts: being worked on now, and still waiting their turn.
  const [active, setActive] = useState<Record<string, boolean>>({});
  const [waiting, setWaiting] = useState<Record<string, boolean>>({});
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [stopped, setStopped] = useState("");
  const [summary, setSummary] = useState<PublishRunSummary | undefined>();
  const [confirm, setConfirm] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(() => {
    setError("");
    setLoading(true);
    api
      .loadBatch(batch)
      .then((v) => ("error" in v ? setError(v.error) : setView(v)))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [batch]);
  useEffect(load, [load]);

  // The reload right after a publish can run before Grail has its events, so a
  // row this page saw published shows Published even while the server says ready.
  const alerts = useMemo(() => withSessionPublishes(view?.alerts ?? [], checks, publishes), [view, checks, publishes]);
  // Check and Publish both act on exactly the selected rows. A row that is no
  // longer ready after a refresh (published, changed by owner) drops out even
  // if it is still ticked.
  const selectedAlerts = alerts.filter((a, i) => selected[String(i)] && a.state === "ready");
  const selectedIds = selectedAlerts.map((a) => a.objectId);
  const passed = selectedAlerts.filter((a) => {
    const c = checks[a.objectId];
    return c && !("error" in c) && c.result === "ready" && !publishes[a.objectId];
  });
  const publishLabel =
    passed.length === selectedIds.length ? `Publish ${passed.length} selected` : `Publish ${passed.length} of ${selectedIds.length} selected`;

  /** Mark a run's alerts as waiting, and the per-alert callbacks that move each through it. */
  const startRun = (kind: "check" | "publish", ids: string[]) => {
    setRunning(kind);
    setStopped("");
    setSummary(undefined);
    setActive({});
    setWaiting(Object.fromEntries(ids.map((id) => [id, true])));
    setProgress({ done: 0, total: ids.length });
    return {
      onStart: (id: string) => {
        setWaiting((prev) => without(prev, id));
        setActive((prev) => ({ ...prev, [id]: true }));
      },
      finished: (id: string) => {
        setActive((prev) => without(prev, id));
        setProgress((p) => ({ ...p, done: p.done + 1 }));
      },
    };
  };
  const endRun = () => {
    setActive({});
    setWaiting({});
    setRunning("");
  };

  const runChecks = async () => {
    const ids = selectedIds;
    // A fresh check replaces the alert's earlier check and publish results.
    const clear = <T,>(prev: Record<string, T>) => Object.fromEntries(Object.entries(prev).filter(([id]) => !ids.includes(id)));
    setChecks(clear);
    setPublishes(clear);
    const run = startRun("check", ids);
    const outcome = await runLimited(
      ids,
      CHECK_CONCURRENCY,
      (id) => api.checkAlert(batch, id),
      (id, r) => {
        setChecks((prev) => ({ ...prev, [id]: r }));
        run.finished(id);
      },
      run.onStart,
    );
    endRun();
    if (outcome === "stopped") setStopped(`Stopped: ${TOKEN_REFUSED}`);
  };

  const runPublish = async () => {
    setConfirm(false);
    const signedOf = (id: string) => {
      const c = checks[id];
      if (!c || "error" in c || c.result !== "ready") throw new Error("not checked");
      return c.signed;
    };
    const ids = passed.map((a) => a.objectId);
    const run = startRun("publish", ids);
    const results: Array<Outcome<PublishResult>> = [];
    const outcome = await runSequential(
      ids,
      (id) => api.publishAlert(signedOf(id)),
      (id, r) => {
        results.push(r);
        setPublishes((prev) => ({ ...prev, [id]: r }));
        run.finished(id);
      },
      run.onStart,
    );
    endRun();
    setSummary(publishRunSummary(results, ids.length, outcome === "stopped", new Date()));
    load();
  };

  /** While `kind` runs: a spinner on the alert being worked on, "Waiting…" on the ones queued. */
  const inRun = (kind: "check" | "publish", id: string, busyText: string): React.ReactElement | undefined =>
    running !== kind ? undefined : active[id] ? <Loading text={busyText} /> : waiting[id] ? <Text>Waiting…</Text> : undefined;

  const selectable = useMemo(() => ({ disableRowSelection: (row: AlertRow) => row.state !== "ready" }), []);
  // Four columns, each a share of the width with a floor, so the table fits a
  // laptop screen: the links sit under the title, the reason under the state,
  // and the publish result under the check. A column without a width is
  // measured once and fixed in pixels, which pushed Links off narrow screens.
  const columns = useMemo<DataTableColumnDef<AlertRow>[]>(
    () => [
      {
        id: "title",
        header: "Alert",
        accessor: "title",
        width: "2fr",
        minWidth: 200,
        cell: ({ rowData }) => (
          <Flex flexDirection="column" gap={4}>
            <Text>{rowData.title}</Text>
            <Flex gap={8} flexWrap="wrap">
              <ExternalLink href={rowData.cardUrl}>review card</ExternalLink>
              <ExternalLink href={rowData.settingsUrl}>alert</ExternalLink>
            </Flex>
          </Flex>
        ),
      },
      {
        id: "state",
        header: "State",
        accessor: (row) => (row.reason ? `${STATE_LABEL[row.state].text}: ${row.reason}` : STATE_LABEL[row.state].text),
        width: "1fr",
        minWidth: 140,
        cell: ({ rowData }) => (
          <Flex flexDirection="column" gap={4} alignItems="flex-start">
            <Chip color={STATE_LABEL[rowData.state].color}>{STATE_LABEL[rowData.state].text}</Chip>
            {rowData.reason && <Text>{rowData.reason}</Text>}
          </Flex>
        ),
      },
      { id: "notes", header: "Reviewer notes", accessor: (row) => row.notes ?? "", width: "2fr", minWidth: 180 },
      {
        id: "result",
        header: "Check and publish",
        accessor: (row) => [checkText(checks[row.objectId]), publishText(publishes[row.objectId])].filter(Boolean).join(" · "),
        cell: ({ rowData }) => {
          const published = publishText(publishes[rowData.objectId]);
          return (
            <Flex flexDirection="column" gap={4}>
              {inRun("check", rowData.objectId, "Checking…") ?? <CheckOutcome r={checks[rowData.objectId]} />}
              {inRun("publish", rowData.objectId, "Publishing…") ??
                (published && (
                  <Text>
                    <Strong>{published}</Strong>
                  </Text>
                ))}
            </Flex>
          );
        },
        width: "3fr",
        minWidth: 220,
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- inRun reads exactly these
    [checks, publishes, active, waiting, running],
  );

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Flex justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={8}>
        <Heading>{batch}</Heading>
        <Flex gap={8}>
          <Button onClick={() => navigate("/")}>All batches</Button>
          <Button onClick={load} disabled={!!running || loading}>
            Refresh
          </Button>
        </Flex>
      </Flex>
      {loading && <Loading text={view ? "Refreshing each alert's state…" : "Loading the batch: its review cards, each live alert and the audit log…"} />}
      {view && (
        <Paragraph>
          {alerts.length} alerts · approvals as of {view.syncedAt ?? "never synced"} ·{" "}
          {alerts.filter((a) => a.state === "published").length} published · {alerts.filter((a) => a.state === "ready").length} ready
        </Paragraph>
      )}
      {view?.ref.problem && (
        <MessageContainer variant="critical">
          <MessageContainer.Description>{view.ref.problem}</MessageContainer.Description>
        </MessageContainer>
      )}
      {view?.inProgressBy && (
        <MessageContainer variant="warning">
          <MessageContainer.Description>
            {view.inProgressBy.name} is also releasing this batch (last action {view.inProgressBy.since.slice(11, 16)} UTC). Agree who goes on.
          </MessageContainer.Description>
        </MessageContainer>
      )}
      {stopped && (
        <MessageContainer variant="critical">
          <MessageContainer.Description>{stopped}</MessageContainer.Description>
        </MessageContainer>
      )}
      {summary && (
        <MessageContainer variant={summary.variant} onDismiss={() => setSummary(undefined)}>
          <MessageContainer.Prefix />
          <MessageContainer.Title>{summary.title}</MessageContainer.Title>
          <MessageContainer.Description>{summary.text}</MessageContainer.Description>
          {summary.published > 0 && (
            <MessageContainer.Actions>
              <Button onClick={() => navigate(`/batch/${batch}/health`)}>Watch on Health</Button>
            </MessageContainer.Actions>
          )}
        </MessageContainer>
      )}
      {error && (
        <MessageContainer variant="critical">
          <MessageContainer.Title>The batch could not be loaded</MessageContainer.Title>
          <MessageContainer.Description>{error}</MessageContainer.Description>
        </MessageContainer>
      )}
      <Flex gap={8} alignItems="center" flexWrap="wrap">
        <Button
          variant="emphasized"
          onClick={() => void runChecks()}
          loading={running === "check"}
          disabled={!!running || !selectedIds.length}
        >
          {running === "check" ? `Checking ${progress.done} of ${progress.total}…` : `Check selected (${selectedIds.length})`}
        </Button>
        <Button
          variant="emphasized"
          color="primary"
          onClick={() => setConfirm(true)}
          loading={running === "publish"}
          disabled={!!running || !passed.length}
        >
          {running === "publish" ? `Publishing ${progress.done} of ${progress.total}…` : publishLabel}
        </Button>
        <Button onClick={() => navigate(`/batch/${batch}/health`)} disabled={!!running}>
          Watch on Health
        </Button>
        <Text>
          Select ready alerts and check them. Publish sends only the selected alerts whose check passed. A check is good for 30 minutes.
          Then watch the published alerts on Health.
        </Text>
      </Flex>
      {view && (
        <DataTable
          fullWidth
          data={alerts}
          columns={columns}
          lineWrap={LINE_WRAP}
          selectableRows={selectable}
          selectedRows={selected}
          onRowSelectionChange={setSelected}
        />
      )}
      <Modal
        title={`Publish ${passed.length} alert${passed.length === 1 ? "" : "s"}?`}
        show={confirm}
        onDismiss={() => setConfirm(false)}
        footer={
          <Flex gap={8} justifyContent="flex-end">
            <Button onClick={() => setConfirm(false)}>Cancel</Button>
            <Button variant="emphasized" color="primary" onClick={() => void runPublish()}>
              Publish
            </Button>
          </Flex>
        }
      >
        <Paragraph>
          This changes the live alerts: {passed.map((a) => a.title).join("; ")}. Each one can be rolled back from the Health page.
        </Paragraph>
      </Modal>
    </Flex>
  );
};
