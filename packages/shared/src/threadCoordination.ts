import {
  isListedThreadLineage,
  THREAD_COORDINATION_MAX_CHANGES,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadCoordination,
  type OrchestrationV2ThreadCoordinationChange,
  type ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

/**
 * Coordination is an explicit relation the user sets between existing threads. It is kept apart
 * from lineage on purpose: nothing routes, hides, settles or deletes threads by it. This module
 * decides whether a change is allowed, all or none; `invertThreadCoordinationChanges` undoes it.
 */

type CoordinatedThread = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "archivedAt" | "coordination"
> & { readonly deletedAt?: DateTime.Utc | null | undefined };

export type ThreadCoordinationProblem =
  | { readonly kind: "tooMany"; readonly count: number }
  /** The command's ordering thread must be one the change names, so its lock covers a changed thread. */
  | { readonly kind: "anchorNotChanged"; readonly threadId: ThreadId }
  | { readonly kind: "duplicate"; readonly threadId: ThreadId }
  | { readonly kind: "missing"; readonly threadId: ThreadId }
  | {
      readonly kind: "notCoordinatable";
      readonly threadId: ThreadId;
      readonly role: "thread" | "coordinator";
    }
  | {
      readonly kind: "changed";
      readonly threadId: ThreadId;
      readonly expected: ThreadId | null;
      readonly current: ThreadId | null;
    }
  | { readonly kind: "self"; readonly threadId: ThreadId }
  | {
      readonly kind: "coordinatorMissing";
      readonly threadId: ThreadId;
      readonly coordinatorThreadId: ThreadId;
    }
  | {
      readonly kind: "coordinatorArchived";
      readonly threadId: ThreadId;
      readonly coordinatorThreadId: ThreadId;
    }
  | {
      readonly kind: "otherProject";
      readonly threadId: ThreadId;
      readonly coordinatorThreadId: ThreadId;
    }
  /** Coordination is one level deep: a coordinator cannot itself be under one. */
  | {
      readonly kind: "coordinatorIsCoordinated";
      readonly threadId: ThreadId;
      readonly coordinatorThreadId: ThreadId;
    }
  | {
      readonly kind: "coordinatesOthers";
      readonly threadId: ThreadId;
      readonly childCount: number;
    };

export interface ThreadCoordinationUpdate {
  readonly threadId: ThreadId;
  readonly coordination: OrchestrationV2ThreadCoordination | null;
}

export type ThreadCoordinationPlan =
  | {
      readonly ok: true;
      /** Threads whose coordinator changes, and rows that lost the field and get it back. */
      readonly updates: ReadonlyArray<ThreadCoordinationUpdate>;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<ThreadCoordinationProblem> };

const isLive = (thread: CoordinatedThread | undefined): thread is CoordinatedThread =>
  thread !== undefined && (thread.deletedAt ?? null) === null;

/** Every thread id a change reads: its threads, and the coordinators it names. */
export function threadCoordinationThreadIds(
  changes: ReadonlyArray<OrchestrationV2ThreadCoordinationChange>,
): ReadonlyArray<ThreadId> {
  const ids = new Set<ThreadId>();
  for (const change of changes) {
    ids.add(change.threadId);
    if (change.coordinatorThreadId !== null) ids.add(change.coordinatorThreadId);
  }
  return [...ids].sort();
}

/**
 * Checks a change against the threads as they are now. `threads` holds every id from
 * `threadCoordinationThreadIds`; `childrenOf` holds each of those threads' current coordinated
 * threads. Any problem fails the whole change, and every problem is reported at once.
 */
export function planThreadCoordination(input: {
  readonly changes: ReadonlyArray<OrchestrationV2ThreadCoordinationChange>;
  /** The thread the command orders on; it must be one of the changed threads. */
  readonly anchorThreadId?: ThreadId;
  readonly threads: ReadonlyMap<ThreadId, CoordinatedThread>;
  readonly childrenOf: ReadonlyMap<ThreadId, ReadonlyArray<ThreadId>>;
  /**
   * The durable coordination record per thread, where one exists. It wins over the thread row,
   * which a build that predates coordination may have rewritten without the field.
   */
  readonly recorded?: ReadonlyMap<ThreadId, OrchestrationV2ThreadCoordination | null>;
  readonly now: DateTime.Utc;
}): ThreadCoordinationPlan {
  const { changes, threads, childrenOf } = input;
  const recorded = input.recorded ?? new Map<ThreadId, OrchestrationV2ThreadCoordination | null>();
  const currentCoordination = (threadId: ThreadId): OrchestrationV2ThreadCoordination | null =>
    recorded.has(threadId)
      ? (recorded.get(threadId) ?? null)
      : (threads.get(threadId)?.coordination ?? null);
  const currentCoordinator = (threadId: ThreadId): ThreadId | null =>
    currentCoordination(threadId)?.coordinatorThreadId ?? null;
  const problems: Array<ThreadCoordinationProblem> = [];
  if (
    input.anchorThreadId !== undefined &&
    !changes.some((change) => change.threadId === input.anchorThreadId)
  ) {
    problems.push({ kind: "anchorNotChanged", threadId: input.anchorThreadId });
  }
  if (changes.length > THREAD_COORDINATION_MAX_CHANGES) {
    problems.push({ kind: "tooMany", count: changes.length });
  }
  const byThread = new Map<ThreadId, OrchestrationV2ThreadCoordinationChange>();
  for (const change of changes) {
    if (byThread.has(change.threadId)) {
      problems.push({ kind: "duplicate", threadId: change.threadId });
      continue;
    }
    byThread.set(change.threadId, change);
  }
  // The coordinator each thread would have once the change applies.
  const finalCoordinator = (threadId: ThreadId): ThreadId | null => {
    const change = byThread.get(threadId);
    return change === undefined ? currentCoordinator(threadId) : change.coordinatorThreadId;
  };
  const finalChildCount = (threadId: ThreadId): number => {
    const children = new Set(childrenOf.get(threadId) ?? []);
    for (const [childId, change] of byThread) {
      if (change.coordinatorThreadId === threadId) children.add(childId);
      else children.delete(childId);
    }
    return children.size;
  };

  for (const change of byThread.values()) {
    const thread = threads.get(change.threadId);
    if (!isLive(thread)) {
      problems.push({ kind: "missing", threadId: change.threadId });
      continue;
    }
    if (!isListedThreadLineage(thread.lineage)) {
      problems.push({ kind: "notCoordinatable", threadId: change.threadId, role: "thread" });
    }
    const current = currentCoordinator(change.threadId);
    if (current !== change.expectedCoordinatorThreadId) {
      problems.push({
        kind: "changed",
        threadId: change.threadId,
        expected: change.expectedCoordinatorThreadId,
        current,
      });
    }
    const coordinatorThreadId = change.coordinatorThreadId;
    // Taking a thread out is always allowed, even when its coordinator was deleted.
    if (coordinatorThreadId === null || coordinatorThreadId === current) continue;
    if (coordinatorThreadId === change.threadId) {
      problems.push({ kind: "self", threadId: change.threadId });
      continue;
    }
    const coordinator = threads.get(coordinatorThreadId);
    if (!isLive(coordinator)) {
      problems.push({ kind: "coordinatorMissing", threadId: change.threadId, coordinatorThreadId });
      continue;
    }
    if (!isListedThreadLineage(coordinator.lineage)) {
      problems.push({
        kind: "notCoordinatable",
        threadId: coordinatorThreadId,
        role: "coordinator",
      });
    }
    if (coordinator.archivedAt !== null) {
      problems.push({
        kind: "coordinatorArchived",
        threadId: change.threadId,
        coordinatorThreadId,
      });
    }
    if (coordinator.projectId !== thread.projectId) {
      problems.push({ kind: "otherProject", threadId: change.threadId, coordinatorThreadId });
    }
    if (finalCoordinator(coordinatorThreadId) !== null) {
      problems.push({
        kind: "coordinatorIsCoordinated",
        threadId: change.threadId,
        coordinatorThreadId,
      });
    }
    const childCount = finalChildCount(change.threadId);
    if (childCount > 0) {
      problems.push({ kind: "coordinatesOthers", threadId: change.threadId, childCount });
    }
  }

  if (problems.length > 0) return { ok: false, problems: dedupeProblems(problems) };

  const updates: Array<ThreadCoordinationUpdate> = [];
  for (const change of byThread.values()) {
    const current = currentCoordination(change.threadId);
    const row = threads.get(change.threadId)?.coordination ?? null;
    if ((current?.coordinatorThreadId ?? null) === change.coordinatorThreadId) {
      // Unchanged, but a row that lost the field gets the durable record back, date included.
      if ((row?.coordinatorThreadId ?? null) !== (current?.coordinatorThreadId ?? null)) {
        updates.push({ threadId: change.threadId, coordination: current });
      }
      continue;
    }
    updates.push({
      threadId: change.threadId,
      coordination:
        change.coordinatorThreadId === null
          ? null
          : { coordinatorThreadId: change.coordinatorThreadId, setAt: input.now },
    });
  }
  return { ok: true, updates };
}

function dedupeProblems(
  problems: ReadonlyArray<ThreadCoordinationProblem>,
): ReadonlyArray<ThreadCoordinationProblem> {
  const seen = new Set<string>();
  return problems.filter((problem) => {
    const key = JSON.stringify(problem);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Server-authored text, so it stays in English; clients that need structure call the planner. */
export function describeThreadCoordinationProblem(problem: ThreadCoordinationProblem): string {
  switch (problem.kind) {
    case "tooMany":
      return `${problem.count} changes is more than ${THREAD_COORDINATION_MAX_CHANGES}.`;
    case "anchorNotChanged":
      return `The command's thread ${problem.threadId} is not one of the changed threads.`;
    case "duplicate":
      return `${problem.threadId} is listed more than once.`;
    case "missing":
      return `${problem.threadId} does not exist or was deleted.`;
    case "notCoordinatable":
      return problem.role === "thread"
        ? `${problem.threadId} is a subagent, side chat or workflow step and cannot be coordinated.`
        : `${problem.threadId} is a subagent, side chat or workflow step and cannot coordinate.`;
    case "changed":
      return `${problem.threadId} is under ${problem.current ?? "no coordinator"}, not ${problem.expected ?? "no coordinator"}.`;
    case "self":
      return `${problem.threadId} cannot coordinate itself.`;
    case "coordinatorMissing":
      return `${problem.threadId}: coordinator ${problem.coordinatorThreadId} does not exist or was deleted.`;
    case "coordinatorArchived":
      return `${problem.threadId}: coordinator ${problem.coordinatorThreadId} is archived.`;
    case "otherProject":
      return `${problem.threadId}: coordinator ${problem.coordinatorThreadId} is in another project.`;
    case "coordinatorIsCoordinated":
      return `${problem.threadId}: coordinator ${problem.coordinatorThreadId} is itself under a coordinator.`;
    case "coordinatesOthers":
      return `${problem.threadId} coordinates ${problem.childCount} threads and cannot be put under another.`;
  }
}

/**
 * The change that undoes `changes` once they applied. Applying requires every expected value to
 * hold, so each thread's previous coordinator is exactly what the change expected.
 */
export function invertThreadCoordinationChanges(
  changes: ReadonlyArray<OrchestrationV2ThreadCoordinationChange>,
): ReadonlyArray<OrchestrationV2ThreadCoordinationChange> {
  return changes.flatMap((change) =>
    change.coordinatorThreadId === change.expectedCoordinatorThreadId
      ? []
      : [
          {
            threadId: change.threadId,
            coordinatorThreadId: change.expectedCoordinatorThreadId,
            expectedCoordinatorThreadId: change.coordinatorThreadId,
          },
        ],
  );
}
