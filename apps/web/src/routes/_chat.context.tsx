import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { ContextAuditPage } from "../components/contextAudit/ContextAuditPage";

export interface ContextAuditSearch {
  /** With a thread, the page audits only that thread. */
  readonly environment?: EnvironmentId;
  readonly thread?: ThreadId;
}

const nonEmpty = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

export const Route = createFileRoute("/_chat/context")({
  validateSearch: (raw: Record<string, unknown>): ContextAuditSearch => {
    const environment = nonEmpty(raw.environment);
    const thread = nonEmpty(raw.thread);
    return {
      ...(environment === null ? {} : { environment: EnvironmentId.make(environment) }),
      ...(thread === null ? {} : { thread: ThreadId.make(thread) }),
    };
  },
  component: ContextAuditRoute,
});

function ContextAuditRoute() {
  const search = Route.useSearch();
  return <ContextAuditPage environmentId={search.environment} threadId={search.thread} />;
}
