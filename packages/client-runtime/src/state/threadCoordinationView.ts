import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  THREAD_COORDINATION_MAX_DEPTH,
  type OrchestrationV2CoordinationSetBy,
} from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";

type CoordinationShell = Pick<
  EnvironmentThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "archivedAt"
  | "coordination"
  | "latestRun"
  | "lastVisitedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
  | "pendingBackgroundTasks"
  | "source"
>;

export interface CoordinatedThreadReport {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  /** 1 for a thread directly under this one, 2 for one under that thread. */
  readonly depth: 1 | 2;
  /** The thread this one is directly under. */
  readonly coordinatorThreadId: ThreadId;
  readonly setBy: OrchestrationV2CoordinationSetBy | null;
  readonly status: ThreadListStatus;
  /** When the thread's latest run finished, or null while none has. */
  readonly finishedAt: string | null;
  readonly finishedStatus: FinishedStatus | null;
  /** It finished a run after the user last opened the coordinator. Opening it clears this. */
  readonly newSinceVisit: boolean;
  readonly archived: boolean;
}

export interface CoordinatorLink {
  readonly threadId: ThreadId;
  /** Null when the thread was deleted or is not loaded. */
  readonly title: string | null;
  readonly projectId: ProjectId | null;
  readonly status: ThreadListStatus | null;
}

export interface ThreadCoordinationView {
  /** The coordinator this thread is under. `title` is null when it was deleted or is not loaded. */
  readonly coordinator: CoordinatorLink | null;
  /** Who made the link to the coordinator, and when. Null `setBy` reads as the user. */
  readonly link: {
    readonly setBy: OrchestrationV2CoordinationSetBy | null;
    readonly setAt: string;
  } | null;
  /** Coordinators above this thread, top first and ending at `coordinator`; empty without one. */
  readonly chain: ReadonlyArray<CoordinatorLink>;
  /** Threads under this one, each followed by the threads under it. Empty when it coordinates none. */
  readonly reports: ReadonlyArray<CoordinatedThreadReport>;
  /** Threads directly under this one. */
  readonly directCount: number;
  /** Direct threads that finished a run since the coordinator was last opened. */
  readonly newReportCount: number;
}

const FINISHED_STATUSES = ["completed", "failed", "interrupted", "cancelled"] as const;
type FinishedStatus = (typeof FINISHED_STATUSES)[number];
const finishedStatusOf = (status: string): FinishedStatus | null =>
  FINISHED_STATUSES.find((finished) => finished === status) ?? null;

/**
 * Passive report-back: the coordinator reads its threads' state from the thread list the client
 * already holds. Nothing is sent to any thread and no agent turn starts. A thread may sit in the
 * middle of a tree, so this reads the coordinators above it and the threads below it.
 */
export function deriveThreadCoordinationView(
  thread: Pick<CoordinationShell, "id" | "coordination" | "lastVisitedAt">,
  threads: ReadonlyArray<CoordinationShell>,
): ThreadCoordinationView {
  const byId = new Map(threads.map((candidate) => [candidate.id, candidate] as const));
  const linkTo = (threadId: ThreadId): CoordinatorLink => {
    const shell = byId.get(threadId);
    return {
      threadId,
      title: shell?.title ?? null,
      projectId: shell?.projectId ?? null,
      status: shell ? resolveThreadListStatus(shell) : null,
    };
  };
  const chain: CoordinatorLink[] = [];
  const seen = new Set<ThreadId>([thread.id]);
  for (
    let next = thread.coordination?.coordinatorThreadId ?? null;
    next !== null && !seen.has(next) && chain.length < THREAD_COORDINATION_MAX_DEPTH - 1;
    next = byId.get(next)?.coordination?.coordinatorThreadId ?? null
  ) {
    seen.add(next);
    chain.unshift(linkTo(next));
  }
  const visitedAt = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NaN;
  const report = (
    candidate: CoordinationShell,
    depth: 1 | 2,
    coordinatorThreadId: ThreadId,
  ): CoordinatedThreadReport => {
    const run = candidate.latestRun;
    const finishedStatus = run ? finishedStatusOf(run.status) : null;
    const finishedAt = finishedStatus === null ? null : (run?.completedAt ?? null);
    const finishedMs = finishedAt === null ? Number.NaN : Date.parse(finishedAt);
    return {
      threadId: candidate.id,
      projectId: candidate.projectId,
      title: candidate.title,
      depth,
      coordinatorThreadId,
      setBy: candidate.coordination?.setBy ?? null,
      status: resolveThreadListStatus(candidate),
      finishedAt,
      finishedStatus: finishedAt === null ? null : finishedStatus,
      newSinceVisit:
        Number.isFinite(finishedMs) && (!Number.isFinite(visitedAt) || finishedMs > visitedAt),
      archived: candidate.archivedAt !== null,
    };
  };
  const under = (coordinatorId: ThreadId, depth: 1 | 2) =>
    threads
      .filter(
        (candidate) =>
          candidate.coordination?.coordinatorThreadId === coordinatorId &&
          candidate.id !== thread.id &&
          // A side chat or subagent forked from a coordinated thread is never coordinated itself.
          isListedThreadLineage(candidate.lineage),
      )
      .map((candidate) => report(candidate, depth, coordinatorId))
      .sort(
        (left, right) =>
          Number(right.newSinceVisit) - Number(left.newSinceVisit) ||
          (right.finishedAt ?? "").localeCompare(left.finishedAt ?? "") ||
          left.title.localeCompare(right.title),
      );
  const direct = under(thread.id, 1);
  // A third level only exists below a thread with no coordinator of its own.
  const reports = direct.flatMap((child) =>
    chain.length > 0 ? [child] : [child, ...under(child.threadId, 2)],
  );
  return {
    coordinator: chain.at(-1) ?? null,
    link: thread.coordination
      ? { setBy: thread.coordination.setBy ?? null, setAt: thread.coordination.setAt }
      : null,
    chain,
    reports,
    directCount: direct.length,
    newReportCount: direct.filter((entry) => entry.newSinceVisit).length,
  };
}
