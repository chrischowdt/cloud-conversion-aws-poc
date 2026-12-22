import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { Button } from "@dynatrace/strato-components/buttons";
import { Chip, MessageContainer } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Modal, Tooltip } from "@dynatrace/strato-components/overlays";
import { DataTable, type DataTableColumnDef } from "@dynatrace/strato-components/tables";
import { ExternalLink, Heading, Paragraph, Text } from "@dynatrace/strato-components/typography";
import Colors from "@dynatrace/strato-design-tokens/colors";

import { Loading } from "../components/Loading";
import { api, runLimited, type AlertRow, type HealthRow, type RollbackResult } from "../release-api";

const HEALTH_CONCURRENCY = 4;

type Row = { alert: AlertRow; health?: HealthRow | { error: string }; rollback?: RollbackResult | { error: string } };

const FLAG_TEXT: Record<string, string> = { noisy: "Noisy", storm: "Storm", errors: "Run errors", warnings: "Run warnings" };

/** Long run problems, notes and rollback answers wrap instead of being cut off. */
const LINE_WRAP = { title: true, before: true, after: true, entities: true, status: true, notes: true, action: true };

const healthOf = (r: Row): HealthRow | undefined => (r.health && !("error" in r.health) ? r.health : undefined);

const when = (ms: number) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const hours = (h: number) => `${h} ${h === 1 ? "hour" : "hours"}`;

/** Where a count comes from: the same number of hours each side of the publish. */
function countTip(h: HealthRow, side: "before" | "after"): string {
  const pub = Date.parse(h.publishedAt);
  const span = h.hoursSince * 36e5;
  return side === "before"
    ? `${h.eventsBefore} alerts raised in the ${hours(h.hoursSince)} before it was published (${when(pub - span)} to ${when(pub)})`
    : `${h.eventsSince} alerts raised in the ${hours(h.hoursSince)} since it was published (${when(pub)} to now)`;
}

/** The window each count covers, shown under it: the same number of hours each side of the publish. */
function range(h: HealthRow, side: "before" | "after"): string {
  const pub = Date.parse(h.publishedAt);
  return side === "before" ? `${when(pub - h.hoursSince * 36e5)} to ${when(pub)}` : `${when(pub)} to now`;
}

function statusText(h: HealthRow): string {
  return h.statusProblems.length
    ? h.statusProblems.map((p) => `${p.status} ×${p.count} in the last ${hours(h.statusWindowHours)}: ${p.message}`).join("; ")
    : "ok";
}

const subdued = { color: Colors.Text.Neutral.Subdued };

/** A count in bold, with the window it covers under it. */
const Count = ({ n, window, tip }: { n: number; window: string; tip: string }) => (
  <Tooltip text={tip}>
    <Flex flexDirection="column" gap={2}>
      <Text textStyle="base-emphasized">{n}</Text>
      <Text textStyle="small" style={subdued}>
        {window}
      </Text>
    </Flex>
  </Tooltip>
);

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
      // Read-only, so several at a time.
      await runLimited(published.map((a) => a.objectId), HEALTH_CONCURRENCY, (id) => api.alertHealth(batch, id), (id, health) =>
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
      // Every column is a share of the width with a floor, so the table fits a
      // laptop screen: when it was published and the alert link sit under the
      // title, the flags in the run status. A column without a width is
      // measured once and fixed in pixels, which pushed columns off narrow screens.
      {
        id: "title",
        header: "Alert",
        accessor: (r) => r.alert.title,
        width: "2fr",
        minWidth: 180,
        cell: ({ rowData }) => {
          const h = healthOf(rowData);
          return (
            <Flex flexDirection="column" gap={2}>
              <Text>{rowData.alert.title}</Text>
              {h && <Text textStyle="small" style={subdued}>{`Published ${when(Date.parse(h.publishedAt))}, ${hours(h.hoursSince)} ago`}</Text>}
              <ExternalLink href={rowData.alert.settingsUrl}>alert</ExternalLink>
            </Flex>
          );
        },
      },
      {
        id: "alerts",
        header: "Alerts raised, same time span before and after",
        columns: [
          {
            id: "before",
            header: "Before",
            width: "1fr",
            minWidth: 100,
            accessor: (r) => healthOf(r)?.eventsBefore ?? -1,
            cell: ({ rowData }) => {
              const h = healthOf(rowData);
              return h ? <Count n={h.eventsBefore} window={range(h, "before")} tip={countTip(h, "before")} /> : (
                <Text />
              );
            },
          },
          {
            id: "after",
            header: "After",
            width: "1fr",
            minWidth: 100,
            accessor: (r) => healthOf(r)?.eventsSince ?? -1,
            cell: ({ rowData }) => {
              const h = healthOf(rowData);
              return h ? <Count n={h.eventsSince} window={range(h, "after")} tip={countTip(h, "after")} /> : (
                <Text />
              );
            },
          },
        ],
      },
      {
        id: "entities",
        header: "Affected entities",
        width: "1fr",
        minWidth: 110,
        accessor: (r) => healthOf(r)?.entitiesSince ?? -1,
        cell: ({ rowData }) => <Text>{healthOf(rowData)?.entitiesSince ?? ""}</Text>,
      },
      {
        id: "status",
        header: "Run status",
        accessor: (r) => {
          const h = healthOf(r);
          const flags = h?.flags.map((f) => FLAG_TEXT[f] ?? f).join(", ");
          const text = h ? statusText(h) : r.health && "error" in r.health ? `Error: ${r.health.error}` : "…";
          return flags ? `${flags}: ${text}` : text;
        },
        cell: ({ rowData }) => {
          if (!rowData.health) return <Loading text="Reading…" />;
          if ("error" in rowData.health) return <Text>{`Error: ${rowData.health.error}`}</Text>;
          const h = rowData.health;
          return (
            <Flex flexDirection="column" gap={4} alignItems="flex-start">
              {h.flags.length > 0 && (
                <Flex gap={4} flexWrap="wrap">
                  {h.flags.map((f) => (
                    <Chip key={f} color={f === "errors" ? "critical" : "warning"}>
                      {FLAG_TEXT[f] ?? f}
                    </Chip>
                  ))}
                </Flex>
              )}
              {h.statusProblems.length || !h.oneOffProblems ? (
                <Text>{statusText(h)}</Text>
              ) : (
                <Tooltip text={`${h.oneOffProblems} failed or warned runs in the last ${hours(h.statusWindowHours)}, left out: fewer than 10 of a kind`}>
                  <Text>ok</Text>
                </Tooltip>
              )}
            </Flex>
          );
        },
        width: "2fr",
        minWidth: 150,
      },
      { id: "notes", header: "Reviewer notes", accessor: (r) => r.alert.notes ?? "", width: "2fr", minWidth: 150 },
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
            <Button color="critical" onClick={() => setConfirm(rowData.alert)}>
              Roll back
            </Button>
          ),
        width: "1fr",
        minWidth: 120,
      },
    ],
    [],
  );

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Flex justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={8}>
        <Heading>{batch} — health</Heading>
        <Flex gap={8}>
          <Button onClick={() => navigate(`/batch/${batch}`)}>Back to the batch</Button>
          <Button onClick={() => void load()} disabled={loading}>
            Refresh
          </Button>
        </Flex>
      </Flex>
      <Paragraph>
        For each published alert: the alerts it raised after it was published against the same number of hours before
        (each count shows the dates it covers), how many entities they were on, and run problems that keep coming back:
        at least 10 failed or warned runs in the last 24 hours, of about 1,440. Fewer, usually the whole environment
        being busy for a moment, are left out. Noisy and storm flags use the thresholds in the app&apos;s settings. Rolling back puts
        the alert&apos;s previous query back; nothing else about it changes.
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
      {rows.length > 0 && <DataTable fullWidth data={rows} columns={columns} lineWrap={LINE_WRAP} />}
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
