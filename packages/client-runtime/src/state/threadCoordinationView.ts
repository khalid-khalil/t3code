import { isListedThreadLineage, type ThreadId } from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";

type CoordinationShell = Pick<
  EnvironmentThreadShell,
  | "id"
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
  readonly title: string;
  readonly status: ThreadListStatus;
  /** When the thread's latest run finished, or null while none has. */
  readonly finishedAt: string | null;
  readonly finishedStatus: FinishedStatus | null;
  /** It finished a run after the user last opened the coordinator. Opening it clears this. */
  readonly newSinceVisit: boolean;
  readonly archived: boolean;
}

export interface ThreadCoordinationView {
  /** The coordinator this thread is under. `title` is null when it was deleted or is not loaded. */
  readonly coordinator: { readonly threadId: ThreadId; readonly title: string | null } | null;
  /** Threads under this one, newest reports first. Empty for a thread that coordinates none. */
  readonly reports: ReadonlyArray<CoordinatedThreadReport>;
  readonly newReportCount: number;
}

const FINISHED_STATUSES = ["completed", "failed", "interrupted", "cancelled"] as const;
type FinishedStatus = (typeof FINISHED_STATUSES)[number];
const finishedStatusOf = (status: string): FinishedStatus | null =>
  FINISHED_STATUSES.find((finished) => finished === status) ?? null;

/**
 * Passive report-back: the coordinator reads its threads' state from the thread list the client
 * already holds. Nothing is sent to any thread and no agent turn starts.
 */
export function deriveThreadCoordinationView(
  thread: Pick<CoordinationShell, "id" | "coordination" | "lastVisitedAt">,
  threads: ReadonlyArray<CoordinationShell>,
): ThreadCoordinationView {
  const coordinatorThreadId = thread.coordination?.coordinatorThreadId ?? null;
  const coordinator =
    coordinatorThreadId === null
      ? null
      : {
          threadId: coordinatorThreadId,
          title: threads.find((candidate) => candidate.id === coordinatorThreadId)?.title ?? null,
        };
  const visitedAt = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NaN;
  const reports = threads
    .filter(
      (candidate) =>
        candidate.coordination?.coordinatorThreadId === thread.id &&
        candidate.id !== thread.id &&
        // A side chat or subagent forked from a coordinated thread is never coordinated itself.
        isListedThreadLineage(candidate.lineage),
    )
    .map((candidate): CoordinatedThreadReport => {
      const run = candidate.latestRun;
      const finishedStatus = run ? finishedStatusOf(run.status) : null;
      const finishedAt = finishedStatus === null ? null : (run?.completedAt ?? null);
      const finishedMs = finishedAt === null ? Number.NaN : Date.parse(finishedAt);
      return {
        threadId: candidate.id,
        title: candidate.title,
        status: resolveThreadListStatus(candidate),
        finishedAt,
        finishedStatus: finishedAt === null ? null : finishedStatus,
        newSinceVisit:
          Number.isFinite(finishedMs) && (!Number.isFinite(visitedAt) || finishedMs > visitedAt),
        archived: candidate.archivedAt !== null,
      };
    })
    .sort(
      (left, right) =>
        Number(right.newSinceVisit) - Number(left.newSinceVisit) ||
        (right.finishedAt ?? "").localeCompare(left.finishedAt ?? "") ||
        left.title.localeCompare(right.title),
    );
  return {
    coordinator,
    reports,
    newReportCount: reports.filter((report) => report.newSinceVisit).length,
  };
}
