import { PageLayout } from "@dynatrace/strato-components/layouts";
import React from "react";
import { Route, Routes } from "react-router-dom";
import { Header } from "./components/Header";
import { Batch } from "./pages/Batch";
import { Batches } from "./pages/Batches";
import { Health } from "./pages/Health";
import { Home } from "./pages/Home";

export const App = () => {
  return (
    <PageLayout>
      <PageLayout.Header>
        <Header />
      </PageLayout.Header>
      <PageLayout.Content>
        <Routes>
          <Route path="/" element={<Batches />} />
          <Route path="/batch/:batch" element={<Batch />} />
          <Route path="/batch/:batch/health" element={<Health />} />
          {/* Feasibility probe (plan Task 1); removed once the connection is confirmed. */}
          <Route path="/check" element={<Home />} />
        </Routes>
      </PageLayout.Content>
    </PageLayout>
  );
};
