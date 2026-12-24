import { CommandId, CoordinationAssignmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2CoordinationAssignment,
  type OrchestrationV2CoordinationWorkError,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpCoordinationAssignInput,
  type OrchestratorMcpCoordinationAssignment,
  type OrchestratorMcpCoordinationAssignResult,
  type OrchestratorMcpCoordinationResultsInput,
  type OrchestratorMcpCoordinationResultsResult,
  type OrchestratorMcpThreadCoordinateInput,
  type OrchestratorMcpThreadCoordinateResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as CoordinationWorkService from "../../../orchestration-v2/CoordinationWorkService.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  assertSendableThread,
  dispatchFailure,
  readCaller,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";

type Work = CoordinationWorkService.CoordinationWorkService["Service"];
type Threads = ThreadManagement.ThreadManagementService["Service"];

const ASK_THE_USER =
  "Ask the user to place it: Thread details → Coordination, or the thread menu's “Coordinate under…”. A thread you start yourself can be put under you with `t3_thread_launch` and `coordinate: true`.";
const INSTRUCTIONS_PREVIEW_CHARS = 400;
const DEFAULT_RESULTS_LIMIT = 20;
const FINISHED = new Set<OrchestrationV2CoordinationAssignment["status"]>([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const refuse = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const workFailure = (
  error: OrchestrationV2CoordinationWorkError,
  missing: OrchestratorMcpFailure["code"] = "invalid_request",
) =>
  refuse(
    error.reason === "notPermitted"
      ? "capability_denied"
      : error.reason === "missing"
        ? missing
        : error.reason === "unavailable"
          ? "orchestration_error"
          : "invalid_request",
    error.message,
  );

const requireWork = (work: Option.Option<Work>) =>
  Effect.fromOption(work).pipe(
    Effect.mapError(() =>
      refuse("orchestration_error", "Coordination work is not available here."),
    ),
  );

const coordinationCommandId = (operation: string, ...parts: ReadonlyArray<string>) =>
  CommandId.make(
    ["command", "mcp", "coordination", operation, ...parts].map(encodeURIComponent).join(":"),
  );

const agentSetBy = (threadId: ThreadId) => ({ actor: "agent", threadId }) as const;

/**
 * Puts a thread this caller just launched under it. The command id comes from the thread, so a
 * retry of the launch replays the link. The launch stands whatever happens here.
 */
export const coordinateLaunchedThread = Effect.fn("McpCoordination.coordinateLaunchedThread")(
  function* (
    threads: Threads,
    callerThreadId: ThreadId | undefined,
    threadId: ThreadId,
  ): Effect.fn.Return<{
    readonly coordinatorThreadId?: ThreadId;
    readonly coordinationError?: string;
  }> {
    if (callerThreadId === undefined) {
      return {
        coordinationError:
          "Only a calling thread can coordinate what it launches; this call has none.",
      };
    }
    return yield* threads
      .dispatch({
        type: "thread.coordination.apply",
        commandId: coordinationCommandId("launch", callerThreadId, threadId),
        threadId,
        changes: [
          { threadId, coordinatorThreadId: callerThreadId, expectedCoordinatorThreadId: null },
        ],
        setBy: agentSetBy(callerThreadId),
      })
      .pipe(
        Effect.as({ coordinatorThreadId: callerThreadId }),
        Effect.catch((error) =>
          Effect.succeed({
            coordinationError: `The thread started but could not be put under you: ${dispatchFailure(error).message}`,
          }),
        ),
      );
  },
);

export const coordinateThread = Effect.fn("McpCoordination.coordinateThread")(function* (
  input: Omit<OrchestratorMcpThreadCoordinateInput, "environmentId">,
) {
  const { scope, threads, caller } = yield* readCaller();
  if (caller === undefined) {
    return yield* refuse("thread_credential_required", "Only a calling thread can coordinate.");
  }
  if (input.action === "link") {
    return yield* refuse(
      "capability_denied",
      `Agents cannot link an existing thread, or put themselves under another. ${ASK_THE_USER}`,
    );
  }
  const own = input.threadId === caller.id;
  const target = own
    ? caller
    : yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
  if (target === null || target.deletedAt !== null) {
    return yield* threadNotFound(threads, scope, input.threadId, "The thread was not found.");
  }
  yield* assertSameLink({ scope, caller }, target);
  const current = target.coordination?.coordinatorThreadId ?? null;
  if (own) {
    if (input.coordinatorThreadId !== undefined && input.coordinatorThreadId !== current) {
      return yield* refuse(
        "invalid_request",
        `This thread is ${current === null ? "not under a coordinator" : `under ${current}`}, not ${input.coordinatorThreadId}.`,
      );
    }
  } else {
    const coordinated = yield* threads
      .getCoordinatedThreadIds(caller.id)
      .pipe(Effect.mapError(unavailable));
    if (!coordinated.includes(target.id)) {
      if (current !== null) {
        return yield* refuse(
          "capability_denied",
          `Thread ${target.id} is under ${current}, not under you. You may only unlink your own threads, or yourself. ${ASK_THE_USER.replace("place it", "change it")}`,
        );
      }
      return { threadId: target.id, coordinatorThreadId: null, changed: false };
    }
  }
  if (current === null) return { threadId: target.id, coordinatorThreadId: null, changed: false };
  yield* threads
    .dispatch({
      type: "thread.coordination.apply",
      // The link's own timestamp keeps a later link, then a later unlink, a new command.
      commandId: coordinationCommandId(
        "unlink",
        caller.id,
        target.id,
        current,
        target.coordination === undefined || target.coordination === null
          ? "none"
          : DateTime.formatIso(target.coordination.setAt),
      ),
      threadId: target.id,
      changes: [
        { threadId: target.id, coordinatorThreadId: null, expectedCoordinatorThreadId: current },
      ],
      setBy: agentSetBy(caller.id),
    })
    .pipe(Effect.mapError(dispatchFailure));
  return {
    threadId: target.id,
    coordinatorThreadId: null,
    changed: true,
  } satisfies OrchestratorMcpThreadCoordinateResult;
});

const preview = (text: string) => {
  const characters = Array.from(text);
  return characters.length <= INSTRUCTIONS_PREVIEW_CHARS
    ? text
    : `${characters.slice(0, INSTRUCTIONS_PREVIEW_CHARS - 1).join("")}…`;
};

const toItem = (
  callerThreadId: ThreadId,
  assignment: OrchestrationV2CoordinationAssignment,
): OrchestratorMcpCoordinationAssignment => {
  const role = assignment.coordinatorThreadId === callerThreadId ? "coordinator" : "child";
  return {
    assignmentId: assignment.id,
    role,
    coordinatorThreadId: assignment.coordinatorThreadId,
    childThreadId: assignment.childThreadId,
    instructions: preview(assignment.instructions),
    status: assignment.status,
    unread:
      role === "coordinator" &&
      FINISHED.has(assignment.status) &&
      assignment.acknowledgedAt === null,
    ...(assignment.childRunId === null ? {} : { childRunId: assignment.childRunId }),
    ...(assignment.result === null ? {} : { result: assignment.result }),
    createdAt: assignment.createdAt,
    ...(assignment.completedAt === null ? {} : { completedAt: assignment.completedAt }),
    ...(assignment.deliveredAt === null ? {} : { deliveredAt: assignment.deliveredAt }),
    ...(assignment.acknowledgedAt === null ? {} : { acknowledgedAt: assignment.acknowledgedAt }),
  };
};

/**
 * Assigns work to a thread directly under the caller. `writesThreads` already holds the target to
 * the same limits as a send; this checks what only an assignment needs.
 */
export const assignWork = Effect.fn("McpCoordination.assignWork")(function* (
  work: Option.Option<Work>,
  input: Omit<OrchestratorMcpCoordinationAssignInput, "environmentId">,
) {
  const service = yield* requireWork(work);
  const { scope, threads, caller } = yield* readCaller();
  if (caller === undefined) {
    return yield* refuse("thread_credential_required", "Only a calling thread can assign work.");
  }
  if (input.threadId === caller.id) {
    return yield* refuse("invalid_request", "A thread cannot assign work to itself.");
  }
  const target = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
  if (target === null || target.deletedAt !== null) {
    return yield* threadNotFound(threads, scope, input.threadId, "The thread was not found.");
  }
  yield* assertSendableThread(target, caller.id);
  if (target.archivedAt !== null) {
    return yield* refuse(
      "thread_not_sendable",
      `Thread ${target.id} is archived. Ask the user to unarchive it before assigning it work.`,
    );
  }
  const coordinated = yield* threads
    .getCoordinatedThreadIds(caller.id)
    .pipe(Effect.mapError(unavailable));
  if (!coordinated.includes(target.id) || !isListedThreadLineage(target.lineage)) {
    return yield* refuse(
      "capability_denied",
      `Thread ${target.id} is not directly under you, so you cannot assign it work. Use \`t3_thread_send\` for a plain message. ${ASK_THE_USER}`,
    );
  }
  // A retry reuses the caller's id; without one each call is its own assignment.
  const assignmentId =
    input.assignmentId ??
    CoordinationAssignmentId.make(`mcp:${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`);
  const assignment = yield* service
    .assign({
      assignmentId,
      coordinatorThreadId: caller.id,
      childThreadId: target.id,
      instructions: input.instructions,
      createdBy: agentSetBy(caller.id),
    })
    .pipe(Effect.mapError((error) => workFailure(error, "thread_not_found")));
  return {
    assignment: toItem(caller.id, assignment),
    link: McpInvocationContext.threadLinkFor(scope, target.id, target.title),
  } satisfies OrchestratorMcpCoordinationAssignResult;
});

export const coordinationResults = Effect.fn("McpCoordination.results")(function* (
  work: Option.Option<Work>,
  input: Omit<OrchestratorMcpCoordinationResultsInput, "environmentId">,
) {
  const service = yield* requireWork(work);
  const { caller } = yield* readCaller();
  if (caller === undefined) {
    return yield* refuse(
      "thread_credential_required",
      "Only a calling thread has coordination work.",
    );
  }
  // Only this thread's own: assignments it gave, or was given.
  const owns = (assignment: OrchestrationV2CoordinationAssignment) =>
    assignment.coordinatorThreadId === caller.id || assignment.childThreadId === caller.id;
  const limit = input.limit ?? DEFAULT_RESULTS_LIMIT;
  const found = yield* service
    .getWork(caller.id)
    .pipe(Effect.mapError((error) => workFailure(error)));
  // Ids and unread counts read past the window `getWork` returns.
  const byIds =
    input.assignmentIds === undefined
      ? undefined
      : (yield* service
          .readAssignments(input.assignmentIds)
          .pipe(Effect.mapError((error) => workFailure(error))))
          .filter(owns)
          .map((assignment) => toItem(caller.id, assignment));
  const unreadWork =
    input.action === "list" && input.unreadOnly === true && byIds === undefined
      ? yield* service
          .unreadWork(caller.id, limit)
          .pipe(Effect.mapError((error) => workFailure(error)))
      : undefined;
  const selected =
    unreadWork !== undefined
      ? unreadWork.assignments.map((assignment) => toItem(caller.id, assignment))
      : (
          byIds ?? found.assignments.filter(owns).map((assignment) => toItem(caller.id, assignment))
        ).filter((item) => input.unreadOnly !== true || item.unread);
  if (input.action === "list") {
    const total = unreadWork?.total ?? selected.length;
    return {
      action: "list",
      assignments: selected.slice(0, limit),
      total,
      truncated:
        total > limit || (unreadWork === undefined && byIds === undefined && found.truncated),
      wakeOnResult: found.settings.wakeOnResult,
    } satisfies OrchestratorMcpCoordinationResultsResult;
  }
  if (input.assignmentIds === undefined) {
    return yield* refuse("invalid_request", "`acknowledge` needs `assignmentIds`.");
  }
  const byId = new Map((byIds ?? []).map((item) => [item.assignmentId, item]));
  const refused = input.assignmentIds.filter((id) => {
    const item = byId.get(id);
    return item === undefined || item.role !== "coordinator" || !FINISHED.has(item.status);
  });
  if (refused.length > 0) {
    return yield* refuse(
      "invalid_request",
      `Nothing was acknowledged. You can only acknowledge finished assignments you coordinate; not so: ${refused.join(", ")}.`,
    );
  }
  const acknowledged = yield* service
    .acknowledgeResults(input.assignmentIds)
    .pipe(Effect.mapError((error) => workFailure(error)));
  return {
    action: "acknowledge",
    assignments: acknowledged.map((assignment) => toItem(caller.id, assignment)),
    total: acknowledged.length,
    truncated: false,
    wakeOnResult: found.settings.wakeOnResult,
  } satisfies OrchestratorMcpCoordinationResultsResult;
});
