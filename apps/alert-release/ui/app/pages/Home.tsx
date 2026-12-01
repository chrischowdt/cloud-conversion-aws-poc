import React, { useState } from "react";

import { functions } from "@dynatrace-sdk/app-utils";
import { Button } from "@dynatrace/strato-components/buttons";
import { CodeSnippet } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Heading, Paragraph } from "@dynatrace/strato-components/typography";

/**
 * Feasibility probe page (plan Task 1). Throwaway: replaced by the batch pages.
 * Runs the `probe` function and shows its JSON, so the migration lead can read
 * which way the token reaches the platform APIs.
 */
export const Home = () => {
  const [result, setResult] = useState<string>("");
  const [running, setRunning] = useState(false);

  const runProbe = async () => {
    setRunning(true);
    try {
      const res = await functions.call("probe");
      setResult(JSON.stringify(await res.json(), null, 2));
    } catch (e) {
      setResult(`The probe failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Flex flexDirection="column" padding={32} gap={16}>
      <Heading>AWS alert release — connection check</Heading>
      <Paragraph>
        Checks that the app can reach the platform with the token in its service user connection setting. It reads one
        audit event and writes one test business event; it changes no settings.
      </Paragraph>
      <Flex>
        <Button variant="emphasized" onClick={() => void runProbe()} disabled={running}>
          {running ? "Running…" : "Run the check"}
        </Button>
      </Flex>
      {result && <CodeSnippet language="json">{result}</CodeSnippet>}
    </Flex>
  );
};
