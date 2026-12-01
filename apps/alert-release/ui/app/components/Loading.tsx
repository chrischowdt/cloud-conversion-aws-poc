import React from "react";

import { ProgressCircle } from "@dynatrace/strato-components/content";
import { Flex } from "@dynatrace/strato-components/layouts";
import { Text } from "@dynatrace/strato-components/typography";

/** A spinner and what it is waiting for: the server functions take a few seconds. */
export const Loading = ({ text }: { text: string }) => (
  <Flex gap={8} alignItems="center">
    <ProgressCircle size="small" aria-label={text} />
    <Text>{text}</Text>
  </Flex>
);
