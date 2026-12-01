import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { Button } from "@dynatrace/strato-components/buttons";
import { Chip, MessageContainer } from "@dynatrace/strato-components/content";
import { TextInput } from "@dynatrace/strato-components/forms";
import { Flex } from "@dynatrace/strato-components/layouts";
import { DataTable, type DataTableColumnDef } from "@dynatrace/strato-components/tables";
import { Heading, Paragraph, Text } from "@dynatrace/strato-components/typography";

import { Loading } from "../components/Loading";
import { api, type BatchOwner, type BatchProgress, type BatchRef, type BatchSummary } from "../release-api";

type Row = { ref: BatchRef; summary?: BatchSummary };
type ChipColor = "neutral" | "primary" | "success" | "warning" | "critical";

const PROGRESS: Record<BatchProgress, { text: string; color: ChipColor }> = {
  "waiting-for-approval": { text: "Waiting for approval", color: "neutral" },
  "not-started": { text: "Ready to release", color: "primary" },
  "in-progress": { text: "In progress", color: "warning" },
  released: { text: "Released", color: "success" },
  problem: { text: "Problem", color: "critical" },
};

const ACTION: Record<string, string> = {
  checked: "Checked",
  published: "Published",
  recorded: "Recorded as published",
  skipped: "Skipped",
  rollback: "Rolled back",
  failed: "Failed",
};

const when = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** Free-text owner of a batch: saved on Enter or when the field loses focus, as a release-log entry. */
const OwnerField = ({ batch, owner, onSaved }: { batch: string; owner?: BatchOwner; onSaved: (batch: string, owner?: BatchOwner) => void }) => {
  const [value, setValue] = useState(owner?.owner ?? "");
  const [status, setStatus] = useState("");
  const saved = useRef(owner?.owner ?? "");
  const saving = useRef(false);

  useEffect(() => {
    saved.current = owner?.owner ?? "";
    setValue(owner?.owner ?? "");
  }, [owner?.owner]);

  const save = () => {
    const next = value.trim();
    if (saving.current || next === saved.current) return;
    saving.current = true;
    setStatus("Saving…");
    api
      .setBatchOwner(batch, next)
      .then((r) => {
        saved.current = r.owner?.owner ?? "";
        setValue(saved.current);
        setStatus("");
        onSaved(batch, r.owner);
      })
      .catch((e: unknown) => setStatus(`Not saved: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        saving.current = false;
      });
  };

  return (
    <Flex flexDirection="column" gap={2}>
      <TextInput
        value={value}
        onChange={(v) => setValue(v)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
        }}
        placeholder="Add an owner"
        maxLength={80}
      />
      {status ? <Text textStyle="small">{status}</Text> : owner && <Text textStyle="small">set by {owner.by}, {when(owner.at)}</Text>}
    </Flex>
  );
};

const count = (row: Row, key: "alerts" | "approved" | "published" | "rolledBack" | "waiting"): string =>
  row.summary && !row.summary.error && !row.ref.problem ? String(row.summary[key]) : "";

/** Every review batch with how far it got; open one to release it. */
export const Batches = () => {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[] | undefined>();
  const [error, setError] = useState("");
  const [summaryError, setSummaryError] = useState("");
  const [loadingSummary, setLoadingSummary] = useState(false);

  const load = useCallback(() => {
    setError("");
    setSummaryError("");
    setLoadingSummary(true);
    // The plain list comes back in a second or two; the progress (every notebook and the release log) follows.
    api
      .listBatches()
      .then((refs) => setRows((prev) => prev ?? refs.map((ref) => ({ ref }))))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    api
      .batchSummary()
      .then((summaries) => setRows(summaries.map((s) => ({ ref: s.ref, summary: s }))))
      .catch((e: unknown) => setSummaryError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoadingSummary(false));
  }, []);
  useEffect(load, [load]);

  const onOwnerSaved = useCallback((batch: string, owner?: BatchOwner) => {
    setRows((prev) =>
      prev?.map((r) => {
        if (r.ref.batch !== batch || !r.summary) return r;
        const summary: BatchSummary = { ...r.summary };
        if (owner) summary.owner = owner;
        else delete summary.owner;
        return { ...r, summary };
      }),
    );
  }, []);

  const columns = useMemo<DataTableColumnDef<Row>[]>(
    () => [
      {
        id: "batch",
        header: "Batch",
        accessor: (row) => row.ref.batch,
        cell: ({ rowData }) => (
          <Button variant="default" onClick={() => navigate(`/batch/${rowData.ref.batch}`)} disabled={!!rowData.ref.problem}>
            {rowData.ref.batch}
          </Button>
        ),
      },
      {
        id: "progress",
        header: "Progress",
        accessor: (row) => row.summary?.progress ?? "",
        cell: ({ rowData }) => {
          const p = rowData.summary?.progress;
          if (!p) return loadingSummary ? <Text>…</Text> : <></>;
          return <Chip color={PROGRESS[p].color}>{PROGRESS[p].text}</Chip>;
        },
      },
      { id: "alerts", header: "Alerts", accessor: (row) => count(row, "alerts"), alignment: "right" },
      { id: "approved", header: "Approved, not yet out", accessor: (row) => count(row, "approved"), alignment: "right" },
      { id: "published", header: "Published", accessor: (row) => count(row, "published"), alignment: "right" },
      { id: "rolledBack", header: "Rolled back", accessor: (row) => count(row, "rolledBack"), alignment: "right" },
      { id: "waiting", header: "Not approved", accessor: (row) => count(row, "waiting"), alignment: "right" },
      {
        id: "owner",
        header: "Owner",
        accessor: (row) => row.summary?.owner?.owner ?? "",
        width: "1.5fr",
        cell: ({ rowData }) =>
          rowData.summary ? <OwnerField batch={rowData.ref.batch} owner={rowData.summary.owner} onSaved={onOwnerSaved} /> : <></>,
      },
      {
        id: "activity",
        header: "Last activity",
        accessor: (row) => row.summary?.lastActivity?.at ?? "",
        width: "1.5fr",
        cell: ({ rowData }) => {
          const a = rowData.summary?.lastActivity;
          return a ? (
            <Text>
              {ACTION[a.action] ?? a.action} by {a.by}, {when(a.at)}
            </Text>
          ) : (
            <></>
          );
        },
      },
      {
        id: "synced",
        header: "Approvals synced",
        accessor: (row) => (row.summary ? (row.summary.syncedAt ?? "never") : ""),
      },
      {
        id: "problem",
        header: "Problem",
        accessor: (row) => row.ref.problem ?? row.summary?.error ?? "",
        width: "1.5fr",
      },
    ],
    [navigate, loadingSummary, onOwnerSaved],
  );

  const totals = useMemo(() => {
    const s = (rows ?? []).map((r) => r.summary).filter((x): x is BatchSummary => !!x);
    if (!s.length) return undefined;
    const sum = (k: "alerts" | "approved" | "published" | "rolledBack" | "waiting") => s.reduce((n, x) => n + x[k], 0);
    const by = (p: BatchProgress) => s.filter((x) => x.progress === p).length;
    return { alerts: sum("alerts"), approved: sum("approved"), published: sum("published"), rolledBack: sum("rolledBack"), waiting: sum("waiting"), released: by("released"), inProgress: by("in-progress") };
  }, [rows]);

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Flex justifyContent="space-between" alignItems="center">
        <Heading>AWS alert release</Heading>
        <Button onClick={load} disabled={loadingSummary}>
          Refresh
        </Button>
      </Flex>
      <Paragraph>
        Each batch is a review notebook of up to 25 migrated alerts. Open a batch to check and publish the alerts its
        reviewers approved, then come back to its Health page to look for noisy alerts. Type your name or team under
        Owner to show who is looking after a batch.
      </Paragraph>
      {totals && rows && (
        <Paragraph>
          {rows.length} batches · {totals.alerts} alerts · {totals.published} published · {totals.approved} approved and not yet
          out · {totals.rolledBack} rolled back · {totals.waiting} not approved · {totals.released} batches released,{" "}
          {totals.inProgress} in progress
        </Paragraph>
      )}
      {error && (
        <MessageContainer variant="critical">
          <MessageContainer.Title>The batches could not be listed</MessageContainer.Title>
          <MessageContainer.Description>{error}</MessageContainer.Description>
        </MessageContainer>
      )}
      {summaryError && (
        <MessageContainer variant="warning">
          <MessageContainer.Title>The progress of the batches could not be read</MessageContainer.Title>
          <MessageContainer.Description>{summaryError}</MessageContainer.Description>
        </MessageContainer>
      )}
      {!rows && !error && <Loading text="Loading the batches…" />}
      {rows && loadingSummary && <Loading text="Reading each batch's approvals and the release log…" />}
      {rows && <DataTable data={rows} columns={columns} />}
      <Paragraph>
        Counts come from the review cards and the app&apos;s release log. A batch page also reads each alert live, so it
        can hold back an alert its owner changed since the review.
      </Paragraph>
    </Flex>
  );
};
