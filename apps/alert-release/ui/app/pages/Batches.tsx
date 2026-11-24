import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { Button } from "@dynatrace/strato-components/buttons";
import { MessageContainer } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { DataTable, type DataTableColumnDef } from "@dynatrace/strato-components/tables";
import { Heading, Paragraph } from "@dynatrace/strato-components/typography";

import { api, type BatchRef } from "../release-api";

/** Every review batch; open one to release it. */
export const Batches = () => {
  const navigate = useNavigate();
  const [batches, setBatches] = useState<BatchRef[] | undefined>();
  const [error, setError] = useState<string>("");

  useEffect(() => {
    api
      .listBatches()
      .then(setBatches)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const columns = useMemo<DataTableColumnDef<BatchRef>[]>(
    () => [
      {
        id: "batch",
        header: "Batch",
        accessor: "batch",
        cell: ({ rowData }) => (
          <Button variant="default" onClick={() => navigate(`/batch/${rowData.batch}`)} disabled={!!rowData.problem}>
            {rowData.batch}
          </Button>
        ),
      },
      { id: "created", header: "Staged", accessor: (row) => row.createdTime.slice(0, 10) },
      { id: "problem", header: "Problem", accessor: (row) => row.problem ?? "" },
    ],
    [navigate],
  );

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Heading>AWS alert release</Heading>
      <Paragraph>
        Each batch is a review notebook of up to 25 migrated alerts. Open a batch to check and publish the alerts its
        reviewers approved, then come back to its Health page to look for noisy alerts.
      </Paragraph>
      {error && (
        <MessageContainer variant="critical">
          <MessageContainer.Title>The batches could not be listed</MessageContainer.Title>
          <MessageContainer.Description>{error}</MessageContainer.Description>
        </MessageContainer>
      )}
      {batches && <DataTable data={batches} columns={columns} />}
      {!batches && !error && <Paragraph>Loading the batches…</Paragraph>}
    </Flex>
  );
};
