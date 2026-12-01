import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { Button } from "@dynatrace/strato-components/buttons";
import { Chip, MessageContainer } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Modal } from "@dynatrace/strato-components/overlays";
import { DataTable, type DataTableColumnDef } from "@dynatrace/strato-components/tables";
import { ExternalLink, Heading, Paragraph } from "@dynatrace/strato-components/typography";

import { Loading } from "../components/Loading";
import { api, runSequential, type AlertRow, type HealthRow, type RollbackResult } from "../release-api";

type Row = { alert: AlertRow; health?: HealthRow | { error: string }; rollback?: RollbackResult | { error: string } };

const FLAG_TEXT: Record<string, string> = { noisy: "Noisy", storm: "Storm", errors: "Run errors" };

/** Published alerts of a batch: events since publishing against before, entities, run errors, and roll back. */
export const Health = () => {
  const { batch = "" } = useParams();
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [stopped, setStopped] = useState("");
  const [confirm, setConfirm] = useState<AlertRow | undefined>();

  const load = useCallback(async () => {
    setError("");
    setStopped("");
    setLoading(true);
    try {
      const view = await api.loadBatch(batch);
      if ("error" in view) throw new Error(view.error);
      const published = view.alerts.filter((a) => a.state === "published");
      setRows(published.map((alert) => ({ alert })));
      await runSequential(published.map((a) => a.objectId), (id) => api.alertHealth(batch, id), (id, health) =>
        setRows((prev) => prev.map((r) => (r.alert.objectId === id ? { ...r, health } : r))),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [batch]);
  useEffect(() => void load(), [load]);

  const rollback = async (alert: AlertRow) => {
    setConfirm(undefined);
    let result: RollbackResult | { error: string };
    try {
      result = await api.rollbackAlert(batch, alert.objectId);
    } catch (e) {
      result = { error: e instanceof Error ? e.message : String(e) };
    }
    if ("stop" in result && result.stop) setStopped("Stopped: the app's token was refused. Tell the migration team.");
    setRows((prev) => prev.map((r) => (r.alert.objectId === alert.objectId ? { ...r, rollback: result } : r)));
  };

  const columns = useMemo<DataTableColumnDef<Row>[]>(
    () => [
      { id: "title", header: "Alert", accessor: (r) => r.alert.title, width: "2fr" },
      {
        id: "events",
        header: "Events since / before",
        accessor: (r) => (r.health && !("error" in r.health) ? `${r.health.eventsSince} / ${r.health.eventsBefore}` : ""),
      },
      { id: "hours", header: "Hours since", accessor: (r) => (r.health && !("error" in r.health) ? String(r.health.hoursSince) : "") },
      { id: "entities", header: "Entities", accessor: (r) => (r.health && !("error" in r.health) ? String(r.health.entitiesSince) : "") },
      {
        id: "status",
        header: "Run status",
        accessor: (r) =>
          r.health && !("error" in r.health)
            ? r.health.statusProblems.map((p) => `${p.status} ×${p.count}: ${p.message}`).join("; ") || "ok"
            : r.health && "error" in r.health
              ? `Error: ${r.health.error}`
              : "…",
        width: "2fr",
      },
      {
        id: "flags",
        header: "Flags",
        accessor: (r) => (r.health && !("error" in r.health) ? r.health.flags.join(",") : ""),
        cell: ({ rowData }) => (
          <Flex gap={4}>
            {rowData.health && !("error" in rowData.health)
              ? rowData.health.flags.map((f) => (
                  <Chip key={f} color={f === "errors" ? "critical" : "warning"}>
                    {FLAG_TEXT[f] ?? f}
                  </Chip>
                ))
              : null}
          </Flex>
        ),
      },
      {
        id: "action",
        header: "",
        accessor: (r) => r.alert.objectId,
        cell: ({ rowData }) =>
          rowData.rollback ? (
            <Paragraph>
              {"error" in rowData.rollback
                ? `Error: ${rowData.rollback.error}`
                : rowData.rollback.result === "rolled-back"
                  ? `Rolled back${rowData.rollback.warning ? ` (${rowData.rollback.warning})` : ""}`
                  : `${rowData.rollback.result === "failed" ? "Failed" : "Refused"}: ${rowData.rollback.reason}`}
            </Paragraph>
          ) : (
            <Flex gap={8}>
              <ExternalLink href={rowData.alert.settingsUrl}>alert</ExternalLink>
              <Button color="critical" onClick={() => setConfirm(rowData.alert)}>
                Roll back
              </Button>
            </Flex>
          ),
        width: "2fr",
      },
    ],
    [],
  );

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Flex justifyContent="space-between" alignItems="center">
        <Heading>{batch} — health</Heading>
        <Flex gap={8}>
          <Button onClick={() => navigate(`/batch/${batch}`)}>Back to the batch</Button>
          <Button onClick={() => void load()} disabled={loading}>
            Refresh
          </Button>
        </Flex>
      </Flex>
      <Paragraph>
        For each published alert: Davis events since it was published against the same length of time before, how many
        entities raised them, and the detector&apos;s run errors. Noisy, storm and error flags use the thresholds in the
        app&apos;s settings. Rolling back puts the alert&apos;s previous query back; nothing else about it changes.
      </Paragraph>
      {error && (
        <MessageContainer variant="critical">
          <MessageContainer.Description>{error}</MessageContainer.Description>
        </MessageContainer>
      )}
      {stopped && (
        <MessageContainer variant="critical">
          <MessageContainer.Description>{stopped}</MessageContainer.Description>
        </MessageContainer>
      )}
      {loading && <Loading text={rows.length ? "Reading each alert's events and run status…" : "Finding the batch's published alerts…"} />}
      {!loading && !rows.length && !error && <Paragraph>No published alerts in this batch yet.</Paragraph>}
      {rows.length > 0 && <DataTable data={rows} columns={columns} />}
      <Modal
        title={`Roll back "${confirm?.title ?? ""}"?`}
        show={!!confirm}
        onDismiss={() => setConfirm(undefined)}
        footer={
          <Flex gap={8} justifyContent="flex-end">
            <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
            <Button variant="emphasized" color="critical" onClick={() => confirm && void rollback(confirm)}>
              Roll back
            </Button>
          </Flex>
        }
      >
        <Paragraph>This puts the alert&apos;s query and event fields back to what they were before the app published it.</Paragraph>
      </Modal>
    </Flex>
  );
};
