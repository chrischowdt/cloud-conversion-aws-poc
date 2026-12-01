import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { Button } from "@dynatrace/strato-components/buttons";
import { Chip, MessageContainer } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Modal } from "@dynatrace/strato-components/overlays";
import { DataTable, type DataTableColumnDef } from "@dynatrace/strato-components/tables";
import { ExternalLink, Heading, Paragraph, Text } from "@dynatrace/strato-components/typography";

import { Loading } from "../components/Loading";
import { api, runSequential, type AlertRow, type AlertState, type BatchView, type CheckResult, type PublishResult } from "../release-api";

type Outcome<T> = T | { error: string };

const STATE_LABEL: Record<AlertState, { text: string; color: "neutral" | "primary" | "success" | "warning" | "critical" }> = {
  ready: { text: "Ready", color: "primary" },
  published: { text: "Published", color: "success" },
  "not-approved": { text: "Not approved", color: "neutral" },
  "changed-by-owner": { text: "Changed by owner", color: "warning" },
  "rolled-back": { text: "Rolled back", color: "warning" },
  missing: { text: "Alert gone", color: "critical" },
};

function checkText(r: Outcome<CheckResult> | undefined): string {
  if (!r) return "";
  if ("error" in r) return `Error: ${r.error}`;
  if (r.result === "ready") return `Passes${r.series !== undefined ? ` (${r.series} series)` : ""}${r.reasons.length ? ` — ${r.reasons[0]}` : ""}`;
  if (r.result === "recorded") return "Already published";
  return `${r.gate}: ${r.reasons[0] ?? ""}`;
}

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
  const [stopped, setStopped] = useState("");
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

  const alerts = useMemo(() => view?.alerts ?? [], [view]);
  const selectedIds = alerts.filter((_a, i) => selected[String(i)]).map((a) => a.objectId);
  const passed = alerts.filter((a) => {
    const c = checks[a.objectId];
    return c && !("error" in c) && c.result === "ready" && !publishes[a.objectId];
  });

  const runChecks = async () => {
    setRunning("check");
    setStopped("");
    const done = await runSequential(selectedIds, (id) => api.checkAlert(batch, id), (id, r) =>
      setChecks((prev) => ({ ...prev, [id]: r })),
    );
    if (done === "stopped") setStopped("Stopped: the app's token was refused. Tell the migration team.");
    setRunning("");
  };

  const runPublish = async () => {
    setConfirm(false);
    setRunning("publish");
    setStopped("");
    const signedOf = (id: string) => {
      const c = checks[id];
      if (!c || "error" in c || c.result !== "ready") throw new Error("not checked");
      return c.signed;
    };
    const done = await runSequential(passed.map((a) => a.objectId), (id) => api.publishAlert(signedOf(id)), (id, r) =>
      setPublishes((prev) => ({ ...prev, [id]: r })),
    );
    if (done === "stopped") setStopped("Stopped: the app's token was refused. Tell the migration team.");
    setRunning("");
    load();
  };

  const selectable = useMemo(() => ({ disableRowSelection: (row: AlertRow) => row.state !== "ready" }), []);
  const columns = useMemo<DataTableColumnDef<AlertRow>[]>(
    () => [
      { id: "title", header: "Alert", accessor: "title", width: "2fr" },
      {
        id: "state",
        header: "State",
        accessor: "state",
        cell: ({ rowData }) => <Chip color={STATE_LABEL[rowData.state].color}>{STATE_LABEL[rowData.state].text}</Chip>,
      },
      { id: "reason", header: "Why", accessor: (row) => row.reason ?? "", width: "2fr" },
      { id: "check", header: "Check", accessor: (row) => checkText(checks[row.objectId]), width: "2fr" },
      { id: "publish", header: "Publish", accessor: (row) => publishText(publishes[row.objectId]), width: "1fr" },
      {
        id: "links",
        header: "Links",
        accessor: "objectId",
        cell: ({ rowData }) => (
          <Flex gap={8}>
            <ExternalLink href={rowData.cardUrl}>review card</ExternalLink>
            <ExternalLink href={rowData.settingsUrl}>alert</ExternalLink>
          </Flex>
        ),
      },
    ],
    [checks, publishes],
  );

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Flex justifyContent="space-between" alignItems="center">
        <Heading>{batch}</Heading>
        <Flex gap={8}>
          <Button onClick={() => navigate("/")}>All batches</Button>
          <Button onClick={() => navigate(`/batch/${batch}/health`)}>Health</Button>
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
      {error && (
        <MessageContainer variant="critical">
          <MessageContainer.Title>The batch could not be loaded</MessageContainer.Title>
          <MessageContainer.Description>{error}</MessageContainer.Description>
        </MessageContainer>
      )}
      <Flex gap={8} alignItems="center">
        <Button variant="emphasized" onClick={() => void runChecks()} disabled={!!running || !selectedIds.length}>
          {running === "check" ? "Checking…" : `Check selected (${selectedIds.length})`}
        </Button>
        <Button variant="emphasized" color="primary" onClick={() => setConfirm(true)} disabled={!!running || !passed.length}>
          {running === "publish" ? "Publishing…" : `Publish ${passed.length} checked`}
        </Button>
        <Text>Select ready alerts, check them, then publish the ones that pass. A check is good for 30 minutes.</Text>
      </Flex>
      {view && (
        <DataTable data={alerts} columns={columns} selectableRows={selectable} selectedRows={selected} onRowSelectionChange={setSelected} />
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
