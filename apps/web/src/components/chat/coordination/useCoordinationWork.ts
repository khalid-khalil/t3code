import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { orchestrationEnvironment } from "../../../state/orchestration";
import { useEnvironmentQuery } from "../../../state/query";
import { COORDINATION_WORK_REFETCH_MS, hasOpenWork } from "./coordinationWork.logic";

/**
 * A thread's assignments and wake setting. Open work is re-read while the page is visible, and
 * the panel calls `refresh` after each change; settled work is not polled.
 */
export function useCoordinationWork(environmentId: EnvironmentId, threadId: ThreadId) {
  const query = useEnvironmentQuery(
    orchestrationEnvironment.coordinationWork({ environmentId, input: { threadId } }),
  );
  const polling = hasOpenWork(query.data?.assignments ?? []);
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer for the server's work state, not derived state
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, COORDINATION_WORK_REFETCH_MS);
    return () => clearInterval(timer);
  }, [polling, refresh]);
  return query;
}
