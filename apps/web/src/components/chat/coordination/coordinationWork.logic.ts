import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS,
  type OrchestrationV2CoordinationAssignment,
  type OrchestrationV2CoordinationAssignmentStatus,
  type OrchestrationV2CoordinationSetBy,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { msg, type Msg } from "gt-react";

type Assignment = OrchestrationV2CoordinationAssignment;
type AssignmentStatus = OrchestrationV2CoordinationAssignmentStatus;

/** How often open work is re-read while the panel is on screen. */
export const COORDINATION_WORK_REFETCH_MS = 5_000;
/** Characters shown before an instruction or result is cut to a preview. */
const COORDINATION_PREVIEW_CHARS = 240;

export type StatusTone = "neutral" | "active" | "done" | "problem" | "attention";

export const ASSIGNMENT_STATUS_PRESENTATION: Record<
  AssignmentStatus,
  { readonly label: string | Msg; readonly tone: StatusTone }
> = {
  queued: { label: msg({ context: "assignment status" })`Queued`, tone: "neutral" },
  running: { label: msg({ context: "assignment status" })`Running`, tone: "active" },
  completed: { label: msg({ context: "assignment status" })`Done`, tone: "done" },
  failed: { label: msg({ context: "assignment status" })`Failed`, tone: "problem" },
  interrupted: { label: msg({ context: "assignment status" })`Interrupted`, tone: "attention" },
  cancelled: { label: msg({ context: "assignment status" })`Cancelled`, tone: "neutral" },
};

/** Solid dot colors only; a status is never shown as a tinted surface. */
export const STATUS_TONE_DOT_CLASS: Record<StatusTone, string> = {
  neutral: "bg-muted-foreground",
  active: "bg-sky-500",
  done: "bg-emerald-500",
  problem: "bg-red-500",
  attention: "bg-amber-500",
};

export function threadStatusTone(status: ThreadListStatus | null): StatusTone {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "limited":
      return "attention";
    case "working":
    case "preparing":
      return "active";
    case "failed":
      return "problem";
    case "ready":
      return "done";
    default:
      return "neutral";
  }
}

export const THREAD_STATUS_LABEL: Record<ThreadListStatus | "unknown", string | Msg> = {
  connecting: msg({ context: "thread status" })`Connecting`,
  reconnecting: msg({ context: "thread status" })`Reconnecting`,
  offline: msg({ context: "thread status" })`Offline`,
  approval: msg({ context: "thread status" })`Needs approval`,
  input: msg({ context: "thread status" })`Needs input`,
  action: msg({ context: "thread status" })`Needs action`,
  request: msg({ context: "thread status" })`Has a request`,
  preparing: msg({ context: "thread status" })`Preparing`,
  working: msg({ context: "thread status" })`Working`,
  waiting: msg({ context: "thread status" })`Waiting`,
  failed: msg({ context: "thread status" })`Failed`,
  limited: msg({ context: "thread status" })`Limit reached`,
  ready: msg({ context: "thread status" })`Idle`,
  unknown: msg({ context: "thread status" })`Not loaded`,
};

export const isOpenAssignment = (assignment: Pick<Assignment, "status">) =>
  assignment.status === "queued" || assignment.status === "running";

export const hasOpenWork = (assignments: ReadonlyArray<Pick<Assignment, "status">>) =>
  assignments.some(isOpenAssignment);

/** Results the coordinator has not marked read: finished work whose result nobody acknowledged. */
export const isUnreadResult = (assignment: Assignment) =>
  !isOpenAssignment(assignment) && assignment.acknowledgedAt === null;

/** Only work that has not started can be cancelled; a running thread is stopped from its own page. */
export const canCancelAssignment = (assignment: Pick<Assignment, "status">) =>
  assignment.status === "queued";

const WORK_ERROR_TAG = "OrchestrationV2CoordinationWorkError";

/** The server's reason for refusing a coordination work request, or null for any other failure. */
export function coordinationWorkRefusalReason(
  error: unknown,
): "notCoordinated" | "missing" | "notPermitted" | "conflict" | "unavailable" | null {
  if (typeof error !== "object" || error === null) return null;
  const { _tag, reason } = error as { _tag?: unknown; reason?: unknown };
  if (_tag !== WORK_ERROR_TAG) return null;
  return reason === "notCoordinated" ||
    reason === "missing" ||
    reason === "notPermitted" ||
    reason === "conflict" ||
    reason === "unavailable"
    ? reason
    : null;
}

/**
 * The wake switch value to show. While a save is in flight, and until a read newer than the save
 * lands, the chosen value stands; after that the server's value does.
 */
export function effectiveWakeOnResult(
  override: { readonly value: boolean; readonly settledAt: number | null } | null,
  serverValue: boolean,
  dataUpdatedAt: number,
): boolean {
  if (override === null) return serverValue;
  return override.settledAt === null || dataUpdatedAt <= override.settledAt
    ? override.value
    : serverValue;
}

/** A finished result that was never sent to the coordinator as a message. */
export const canDeliverResult = (assignment: Assignment) =>
  !isOpenAssignment(assignment) && assignment.deliveredAt === null;

export interface SplitWork {
  /** Work this thread sent to threads under it, newest first. */
  readonly sent: ReadonlyArray<Assignment>;
  /** Work this thread was given by its coordinator, newest first. */
  readonly received: ReadonlyArray<Assignment>;
  readonly unreadCount: number;
  readonly openCountByChild: ReadonlyMap<ThreadId, number>;
}

export function splitCoordinationWork(
  threadId: ThreadId,
  assignments: ReadonlyArray<Assignment>,
): SplitWork {
  const newestFirst = assignments.toSorted((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
  const sent = newestFirst.filter((assignment) => assignment.coordinatorThreadId === threadId);
  const received = newestFirst.filter(
    (assignment) =>
      assignment.childThreadId === threadId && assignment.coordinatorThreadId !== threadId,
  );
  const openCountByChild = new Map<ThreadId, number>();
  for (const assignment of sent) {
    if (!isOpenAssignment(assignment)) continue;
    openCountByChild.set(
      assignment.childThreadId,
      (openCountByChild.get(assignment.childThreadId) ?? 0) + 1,
    );
  }
  return { sent, received, unreadCount: sent.filter(isUnreadResult).length, openCountByChild };
}

export function textPreview(
  text: string,
  limit = COORDINATION_PREVIEW_CHARS,
): { readonly text: string; readonly clipped: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return { text: trimmed, clipped: false };
  return { text: `${trimmed.slice(0, limit).trimEnd()}…`, clipped: true };
}

export type InstructionsProblem = "empty" | "tooLong";

export function instructionsProblem(text: string): InstructionsProblem | null {
  const length = text.trim().length;
  if (length === 0) return "empty";
  return length > COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS ? "tooLong" : null;
}

/** "agent" links name the agent's thread; anything else, including no record, reads as the user. */
export function linkedByAgentThreadId(
  setBy: OrchestrationV2CoordinationSetBy | null | undefined,
): ThreadId | "unknown" | null {
  if (setBy?.actor !== "agent") return null;
  return setBy.threadId ?? "unknown";
}

/**
 * One id per distinct request: a retry of the same child and instructions reuses it, so the
 * server never assigns twice, while an edit gets a new one instead of conflicting with the first.
 */
export function nextAssignmentIdSlot<Id extends string>(
  previous: { readonly signature: string; readonly id: Id } | null,
  signature: string,
  makeId: () => Id,
): { readonly signature: string; readonly id: Id } {
  return previous?.signature === signature ? previous : { signature, id: makeId() };
}

export const assignmentSignature = (childThreadId: ThreadId, instructions: string) =>
  JSON.stringify([childThreadId, instructions.trim()]);
