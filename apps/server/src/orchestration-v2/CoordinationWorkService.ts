import {
  CommandId,
  type CoordinationAssignmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  COORDINATION_RESULT_MAX_CHARS,
  COORDINATION_WORK_LIMIT,
  isListedThreadLineage,
  type OrchestrationV2CoordinationAssignment,
  type OrchestrationV2CoordinationAssignmentStatus,
  type OrchestrationV2CoordinationSetBy,
  type OrchestrationV2CoordinationSettings,
  type OrchestrationV2CoordinationWork,
  OrchestrationV2CoordinationWorkError,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Work a coordinator sends to threads under it, and their results. Durable and retry-safe by
 * assignment id; messages queue after the active turn, so nothing busy is interrupted. Grants
 * nothing: callers authorize as they would to read or send to these threads.
 */
export interface CoordinationWorkServiceShape {
  /** Assignments where `threadId` is the coordinator or the child, newest first, and its settings. */
  readonly getWork: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2CoordinationWork, OrchestrationV2CoordinationWorkError>;
  readonly assign: (input: {
    readonly assignmentId: CoordinationAssignmentId;
    readonly coordinatorThreadId: ThreadId;
    readonly childThreadId: ThreadId;
    readonly instructions: string;
    readonly createdBy: OrchestrationV2CoordinationSetBy;
  }) => Effect.Effect<OrchestrationV2CoordinationAssignment, OrchestrationV2CoordinationWorkError>;
  readonly setSettings: (
    settings: OrchestrationV2CoordinationSettings,
  ) => Effect.Effect<OrchestrationV2CoordinationSettings, OrchestrationV2CoordinationWorkError>;
  /** The assignments with these ids that exist, in any number. */
  readonly readAssignments: (
    assignmentIds: ReadonlyArray<CoordinationAssignmentId>,
  ) => Effect.Effect<
    ReadonlyArray<OrchestrationV2CoordinationAssignment>,
    OrchestrationV2CoordinationWorkError
  >;
  /** The coordinator's finished, unacknowledged assignments: the newest `limit`, and how many. */
  readonly unreadWork: (
    coordinatorThreadId: ThreadId,
    limit: number,
  ) => Effect.Effect<
    {
      readonly assignments: ReadonlyArray<OrchestrationV2CoordinationAssignment>;
      readonly total: number;
    },
    OrchestrationV2CoordinationWorkError
  >;
  /**
   * Cancels work that has not started: marks it cancelled and cancels the child's queued run.
   * Running work is refused (stop the child thread instead); finished work is returned as is.
   * Idempotent.
   */
  readonly cancel: (
    assignmentIds: ReadonlyArray<CoordinationAssignmentId>,
  ) => Effect.Effect<
    ReadonlyArray<OrchestrationV2CoordinationAssignment>,
    OrchestrationV2CoordinationWorkError
  >;
  /** Sends finished results to their coordinator now, whatever its setting. Idempotent. */
  readonly deliverResults: (
    assignmentIds: ReadonlyArray<CoordinationAssignmentId>,
  ) => Effect.Effect<
    ReadonlyArray<OrchestrationV2CoordinationAssignment>,
    OrchestrationV2CoordinationWorkError
  >;
  /** Marks finished results read. Idempotent. */
  readonly acknowledgeResults: (
    assignmentIds: ReadonlyArray<CoordinationAssignmentId>,
  ) => Effect.Effect<
    ReadonlyArray<OrchestrationV2CoordinationAssignment>,
    OrchestrationV2CoordinationWorkError
  >;
}

export class CoordinationWorkService extends Context.Service<
  CoordinationWorkService,
  CoordinationWorkServiceShape
>()("t3/orchestration-v2/CoordinationWorkService") {}

const ASSIGN_MESSAGE_PREFIX = "message:coordination-assign:";

interface AssignmentRow {
  readonly assignment_id: string;
  readonly coordinator_thread_id: string;
  readonly child_thread_id: string;
  readonly instructions: string;
  readonly status: string;
  readonly created_by_actor: string;
  readonly created_by_thread_id: string | null;
  readonly child_message_id: string;
  readonly child_run_id: string | null;
  readonly result_text: string | null;
  readonly result_truncated: number | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly delivered_at: string | null;
  readonly acknowledged_at: string | null;
}

const toAssignment = (row: AssignmentRow): OrchestrationV2CoordinationAssignment => ({
  id: row.assignment_id as CoordinationAssignmentId,
  coordinatorThreadId: ThreadId.make(row.coordinator_thread_id),
  childThreadId: ThreadId.make(row.child_thread_id),
  instructions: row.instructions,
  status: row.status as OrchestrationV2CoordinationAssignmentStatus,
  createdBy: {
    actor: row.created_by_actor === "agent" ? "agent" : "user",
    ...(row.created_by_thread_id === null
      ? {}
      : { threadId: ThreadId.make(row.created_by_thread_id) }),
  },
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  childRunId: row.child_run_id === null ? null : RunId.make(row.child_run_id),
  result:
    row.result_text === null
      ? null
      : { text: row.result_text, truncated: row.result_truncated === 1 },
  completedAt: row.completed_at,
  deliveredAt: row.delivered_at,
  acknowledgedAt: row.acknowledged_at,
});

const capResult = (text: string) => {
  if (text.length <= COORDINATION_RESULT_MAX_CHARS) return { text, truncated: false };
  let end = COORDINATION_RESULT_MAX_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
};

const terminalStatus = (
  status: OrchestrationV2Run["status"],
): OrchestrationV2CoordinationAssignmentStatus | null => {
  switch (status) {
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
      return status;
    case "rolled_back":
      return "cancelled";
    default:
      return null;
  }
};

const notificationOutcome = (status: OrchestrationV2CoordinationAssignmentStatus) =>
  status === "completed" || status === "failed" || status === "cancelled" ? status : "updated";

const isWorkError = Schema.is(OrchestrationV2CoordinationWorkError);

const unavailable = (message: string) =>
  new OrchestrationV2CoordinationWorkError({ reason: "unavailable", message });

const continuedRunId = (run: OrchestrationV2Run) =>
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const MAX_CONTINUATION_CHAIN = 50;
const DELIVERY_RETRIES = 4;
const HELD_RECHECKS = 12;
const HELD_RECHECK_INTERVAL = "5 minutes";
const FINISHED_STATUSES = "('completed', 'failed', 'interrupted', 'cancelled')";

// Refusals no retry can fix. Anything else (storage, startup, a busy provider) is transient.
const REFUSAL_TAGS = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
  "OrchestratorCommandIdConflictError",
  "OrchestratorThreadAboveModeLimitError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorSteerBlockedByQuestionError",
  "OrchestratorSubagentThreadReadOnlyError",
  "OrchestratorThreadMovedError",
  "OrchestratorThreadAlreadyExistsError",
]);

/** Why the child will never take this work, or undefined when a retry could still succeed. */
const refusalReason = (error: unknown): string | undefined => {
  if (isWorkError(error)) return error.reason === "unavailable" ? undefined : error.message;
  if (typeof error !== "object" || error === null || !("_tag" in error)) return undefined;
  const { _tag: tag } = error;
  const message = error instanceof Error ? error.message : undefined;
  const cause = "cause" in error ? error.cause : undefined;
  if (tag === "OrchestratorDispatchError" || tag === "OrchestratorCommandRejectedError") {
    // A text cause is the engine's own refusal; anything else wraps a storage failure.
    if (typeof cause === "string" && cause.length > 0) return cause;
    return tag === "OrchestratorCommandRejectedError" ? message : undefined;
  }
  return typeof tag === "string" && REFUSAL_TAGS.has(tag) ? message : undefined;
};

export const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  const sql = yield* SqlClient.SqlClient;
  const locks = yield* KeyedLock.make<CoordinationAssignmentId>();

  // Child threads with work a run could still move; most threads never appear, so the event
  // stream skips them before taking any lock.
  const openChildren = new Set<string>();
  const inflight = new Set<Deferred.Deferred<void>>();

  const failing = (what: string) =>
    Effect.catch((error: unknown) =>
      isWorkError(error)
        ? Effect.fail(error)
        : Effect.logWarning(what, { error }).pipe(
            Effect.andThen(Effect.fail(unavailable(`${what}. Try again in a moment.`))),
          ),
    );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  /** Runs `effect` off the caller's fiber; `idle` waits for what is still running. */
  const background = Effect.fnUntraced(function* (effect: Effect.Effect<void>) {
    const done = yield* Deferred.make<void>();
    inflight.add(done);
    yield* effect.pipe(
      Effect.ensuring(
        Effect.andThen(
          Effect.sync(() => inflight.delete(done)),
          Deferred.succeed(done, undefined),
        ),
      ),
      Effect.forkDetach,
    );
  });
  const idle = Effect.suspend(() =>
    Effect.forEach([...inflight], (done) => Deferred.await(done), { discard: true }),
  );

  const selectOne = (id: string) =>
    sql<AssignmentRow>`
      SELECT * FROM orchestration_v2_coordination_assignments WHERE assignment_id = ${id}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const selectMany = Effect.fnUntraced(function* (ids: ReadonlyArray<CoordinationAssignmentId>) {
    const rows = [];
    for (const id of ids) {
      const row = yield* selectOne(id);
      if (row === undefined) {
        return yield* new OrchestrationV2CoordinationWorkError({
          reason: "missing",
          message: `There is no coordination assignment ${id}. Read the coordinator's work to see its assignments.`,
        });
      }
      rows.push(row);
    }
    return rows;
  });

  const wakesOnResult = (coordinatorThreadId: string) =>
    sql<{ wake_on_result: number }>`
      SELECT wake_on_result FROM orchestration_v2_coordination_settings
      WHERE coordinator_thread_id = ${coordinatorThreadId}`.pipe(
      Effect.map((rows) => rows[0]?.wake_on_result === 1),
    );

  // Work a run can still move: open, or interrupted and not yet sent, so a later continuation
  // reopens it.
  const refreshOpen = (childThreadId: string) =>
    sql<{ n: number }>`
      SELECT 1 AS n FROM orchestration_v2_coordination_assignments
      WHERE child_thread_id = ${childThreadId}
        AND (status IN ('queued', 'running') OR (status = 'interrupted' AND delivered_at IS NULL AND acknowledged_at IS NULL))
      LIMIT 1`.pipe(
      Effect.flatMap((rows) =>
        Effect.sync(() => {
          if (rows.length > 0) openChildren.add(childThreadId);
          else openChildren.delete(childThreadId);
        }),
      ),
    );

  const labelOf = (title: string | undefined, fallback: string) => reportLabel(title) ?? fallback;

  // Same limits as t3_thread_send: the child must be a live, listed thread.
  const childRefusal = (child: {
    readonly id: ThreadId;
    readonly archivedAt: unknown;
    readonly deletedAt: unknown;
    readonly lineage: Parameters<typeof isListedThreadLineage>[0];
  }) =>
    child.deletedAt !== null
      ? new OrchestrationV2CoordinationWorkError({
          reason: "missing",
          message: `Thread ${child.id} was deleted, so it cannot take work.`,
        })
      : child.archivedAt !== null
        ? new OrchestrationV2CoordinationWorkError({
            reason: "notPermitted",
            message: `Thread ${child.id} is archived. Unarchive it before assigning it work.`,
          })
        : !isListedThreadLineage(child.lineage)
          ? new OrchestrationV2CoordinationWorkError({
              reason: "notPermitted",
              message: `Thread ${child.id} is a subagent, side chat or workflow step, which take no assigned work.`,
            })
          : undefined;

  const sendToChild = Effect.fnUntraced(function* (row: AssignmentRow) {
    const [coordinator, child] = yield* Effect.all([
      projections.findThread(ThreadId.make(row.coordinator_thread_id)),
      projections.findThread(ThreadId.make(row.child_thread_id)),
    ]);
    if (coordinator === null || child === null) {
      return yield* new OrchestrationV2CoordinationWorkError({
        reason: "missing",
        message: `Thread ${coordinator === null ? row.coordinator_thread_id : row.child_thread_id} does not exist.`,
      });
    }
    const refused = childRefusal(child);
    if (refused !== undefined) return yield* refused;
    // The message exists once the dispatch landed, so a retry only replays it.
    const sent = yield* projections.getThreadRecords(child.id, ["messages"], {
      messageIds: [MessageId.make(row.child_message_id)],
    });
    if (sent.messages.some((message) => message.id === row.child_message_id)) return;
    yield* worktreeRestore.restore(child).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2CoordinationWorkError({
            reason: "notPermitted",
            message: `The thread's worktree is missing and could not be restored: ${cause.message}`,
          }),
      ),
    );
    // The restore can take a while; a cancel that landed meanwhile wins.
    if ((yield* selectOne(row.assignment_id))?.status !== "queued") return;
    const label = labelOf(coordinator.title, "a coordinator thread");
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:coordination-assign:${row.assignment_id}`),
      threadId: child.id,
      messageId: MessageId.make(row.child_message_id),
      senderThreadId: coordinator.id,
      text: `${row.instructions}\n\n---\nThis work was assigned by coordinator thread "${label}" (${coordinator.id}). Your final reply to it is returned to that thread as the result.`,
      notification: {
        source: {
          kind: "coordination",
          assignmentIds: [row.assignment_id as CoordinationAssignmentId],
        },
        outcome: "updated",
        summary: `Work from ${label}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      // A notification must come from the server as an agent message; the row records who asked.
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // The coordinator already knows (assign returns the row), so a failed send never wakes it.
  const failAssignment = (id: string, reason: string) =>
    locks.withLock(
      id as CoordinationAssignmentId,
      Effect.gen(function* () {
        const at = yield* nowIso;
        const result = capResult(reason);
        yield* sql`
          UPDATE orchestration_v2_coordination_assignments
          SET status = 'failed', result_text = ${result.text},
              result_truncated = ${result.truncated ? 1 : 0}, completed_at = ${at},
              delivered_at = ${at}, updated_at = ${at}
          WHERE assignment_id = ${id} AND status = 'queued' AND child_run_id IS NULL`;
        const row = yield* selectOne(id);
        if (row !== undefined) yield* refreshOpen(row.child_thread_id);
      }),
    );

  // A refusal fails the row; anything else leaves it queued for the caller or recovery to retry.
  // Assignments whose message is on its way; cancel waits for the send to settle instead of
  // racing it, since a started run cannot be taken back.
  const sending = new Set<string>();
  const sendOrFail = (row: AssignmentRow) =>
    Effect.suspend(() => {
      sending.add(row.assignment_id);
      return sendOrFailUnguarded(row).pipe(
        Effect.ensuring(Effect.sync(() => sending.delete(row.assignment_id))),
      );
    });
  const sendOrFailUnguarded = Effect.fnUntraced(function* (row: AssignmentRow) {
    // A cancel can land between saving and sending: check first, and undo a send it raced.
    if ((yield* selectOne(row.assignment_id))?.status !== "queued") return;
    const sent = yield* Effect.result(sendToChild(row));
    if (!Result.isFailure(sent)) {
      if ((yield* selectOne(row.assignment_id))?.status !== "cancelled") return;
      const { runs } = yield* projections.getThreadRecords(ThreadId.make(row.child_thread_id), [
        "runs",
      ]);
      const run = runs.find((candidate) => candidate.userMessageId === row.child_message_id);
      if (run?.status !== "queued") return;
      yield* engine.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:coordination-cancel:${row.assignment_id}`),
        threadId: run.threadId,
        runId: run.id,
      });
      return;
    }
    const reason = refusalReason(sent.failure);
    if (reason === undefined) return yield* sent.failure;
    yield* Effect.logWarning("a coordination assignment was refused", {
      assignmentId: row.assignment_id,
      reason,
    });
    yield* failAssignment(row.assignment_id, reason);
  });

  // Callers hold the assignment's lock.
  const deliverLocked = Effect.fnUntraced(function* (row: AssignmentRow) {
    if (row.completed_at === null || row.delivered_at !== null) return row;
    // A deleted coordinator can never take the result; stop owing it instead of retrying forever.
    const target = yield* projections.findThread(ThreadId.make(row.coordinator_thread_id));
    if (target === null || target.deletedAt !== null) {
      const at = yield* nowIso;
      yield* sql`
        UPDATE orchestration_v2_coordination_assignments
        SET delivered_at = ${at}, updated_at = ${at}
        WHERE assignment_id = ${row.assignment_id} AND delivered_at IS NULL`;
      yield* Effect.logInfo("dropped a coordination result for a deleted coordinator", {
        assignmentId: row.assignment_id,
      });
      yield* refreshOpen(row.child_thread_id);
      return (yield* selectOne(row.assignment_id)) ?? row;
    }
    const [coordinator, child] = yield* Effect.all([
      projections.getThread(ThreadId.make(row.coordinator_thread_id)),
      projections.getThread(ThreadId.make(row.child_thread_id)),
    ]);
    // A delivery that landed but was not recorded must not be sent again: its text can change
    // with a rename, and the command id would then conflict.
    const landed = yield* projections.getThreadRecords(coordinator.id, ["messages"], {
      messageIds: [MessageId.make(`message:coordination-result:${row.assignment_id}`)],
    });
    if (landed.messages.length > 0) {
      const at = yield* nowIso;
      yield* sql`
        UPDATE orchestration_v2_coordination_assignments
        SET delivered_at = ${at}, updated_at = ${at}
        WHERE assignment_id = ${row.assignment_id} AND delivered_at IS NULL`;
      yield* refreshOpen(row.child_thread_id);
      return (yield* selectOne(row.assignment_id)) ?? row;
    }
    const label = labelOf(child.title, "a coordinated thread");
    const status = row.status as OrchestrationV2CoordinationAssignmentStatus;
    const result = row.result_text?.trim() ?? "";
    const text = [
      `Coordination result from "${label}" (thread ${child.id}): the work ${row.assignment_id} ${status}.`,
      result.length === 0 ? "The thread left no reply text." : `Its reply:\n\n${result}`,
      row.result_truncated === 1 ? "The reply above was cut short." : null,
      `Read the full thread with t3_thread_read (threadId ${child.id}). When you have used this result, acknowledge it with t3_coordination_results (assignment ${row.assignment_id}).`,
    ]
      .filter((part) => part !== null)
      .join("\n\n");
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:coordination-result:${row.assignment_id}`),
      threadId: coordinator.id,
      messageId: MessageId.make(`message:coordination-result:${row.assignment_id}`),
      text,
      notification: {
        source: {
          kind: "coordination",
          assignmentIds: [row.assignment_id as CoordinationAssignmentId],
          childThreadId: child.id,
        },
        outcome: notificationOutcome(status),
        summary: `Result from ${label}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    const at = yield* nowIso;
    yield* sql`
      UPDATE orchestration_v2_coordination_assignments
      SET delivered_at = ${at}, updated_at = ${at}
      WHERE assignment_id = ${row.assignment_id} AND delivered_at IS NULL`;
    const delivered = (yield* selectOne(row.assignment_id)) ?? row;
    yield* refreshOpen(row.child_thread_id);
    return delivered;
  });

  // Delivers a finished, unread result if its coordinator wakes. Idempotent by command id.
  const deliverIfWaking = (id: CoordinationAssignmentId) =>
    locks.withLock(
      id,
      Effect.gen(function* () {
        const row = yield* selectOne(id);
        if (row === undefined || row.acknowledged_at !== null) return;
        if (yield* wakesOnResult(row.coordinator_thread_id)) yield* deliverLocked(row);
      }),
    );

  // A failed delivery retries with backoff a few times, then waits for startup recovery.
  const deliverWithRetry = (id: CoordinationAssignmentId) =>
    deliverIfWaking(id).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("delivering a coordination result failed; retrying", {
          assignmentId: id,
          cause,
        }).pipe(
          Effect.andThen(
            background(
              deliverIfWaking(id).pipe(
                Effect.retry({
                  schedule: Schedule.exponential("1 second"),
                  times: DELIVERY_RETRIES,
                }),
                Effect.catchCause((retryCause) =>
                  Effect.logWarning("giving up on a coordination result until the next start", {
                    assignmentId: id,
                    cause: retryCause,
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    );

  const readRunResult = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const records = yield* projections.getThreadRecords(
      run.threadId,
      ["messages", "turnItems", "providerTurns"],
      {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunIds: [run.id],
        turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES],
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      },
    );
    return capResult(subagentResultForRun(records, run).text);
  });

  // The run that carries `run` on: an existing continuation, followed to its end.
  const followContinuations = Effect.fnUntraced(function* (start: OrchestrationV2Run) {
    let current = start;
    for (let step = 0; step < MAX_CONTINUATION_CHAIN && current.status === "interrupted"; step++) {
      const { runs } = yield* projections.getThreadRecords(current.threadId, ["runs"]);
      const successor = runs
        .filter((candidate) => continuedRunId(candidate) === current.id)
        .toSorted((a, b) => a.ordinal - b.ordinal)[0];
      if (successor === undefined) break;
      current = successor;
    }
    return current;
  });

  // Moves an assignment along with its run and its continuations. Returns whether it finished,
  // so the caller can deliver the result. `chained` trusts a run found by walking the chain.
  // Work held for a continuation that never comes would stay running until a restart, so look
  // again on a bounded schedule; a restart's recovery covers anything longer.
  const heldRechecks = new Map<string, number>();
  const recheckHeld = (
    assignmentId: CoordinationAssignmentId,
    run: OrchestrationV2Run,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const key = `${assignmentId}:${run.id}`;
      const count = heldRechecks.get(key) ?? 0;
      if (count < 0 || count >= HELD_RECHECKS) return Effect.void;
      heldRechecks.set(key, -1 - count);
      return background(
        Effect.sleep(HELD_RECHECK_INTERVAL).pipe(
          Effect.andThen(Effect.sync(() => heldRechecks.set(key, count + 1))),
          Effect.andThen(Effect.suspend(() => syncRun(assignmentId, run, true))),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("rechecking held coordination work failed", { assignmentId, cause }),
          ),
        ),
      );
    });

  const syncRun = (
    assignmentId: CoordinationAssignmentId,
    start: OrchestrationV2Run,
    chained = false,
  ) =>
    locks
      .withLock(
        assignmentId,
        Effect.gen(function* () {
          const row = yield* selectOne(assignmentId);
          if (row === undefined) return false;
          const reopenable =
            row.status === "interrupted" &&
            row.delivered_at === null &&
            row.acknowledged_at === null;
          if (row.status !== "queued" && row.status !== "running" && !reopenable) return false;
          const continues = row.child_run_id !== null && continuedRunId(start) === row.child_run_id;
          const own = row.child_message_id === start.userMessageId || row.child_run_id === start.id;
          if (!chained && !own && !continues) return false;
          if (reopenable && !continues && !chained) return false;
          const at = yield* nowIso;
          const run = yield* followContinuations(start);
          const terminal = terminalStatus(run.status);
          // A continuation that is coming keeps the work running on the run that was cut short.
          // Usage-limit recovery that will resume this very run holds it too.
          const limit = (yield* projections.findThread(run.threadId))?.limitRecovery;
          const held =
            terminal === "interrupted" &&
            ((yield* engine.restartContinuationPending(run)) ||
              (limit?.runId === run.id && limit.autoResume));
          if (terminal === null || held) {
            const status = !held && run.status === "queued" ? "queued" : "running";
            if (row.status === status && row.child_run_id === run.id) {
              if (held) yield* recheckHeld(assignmentId, run);
              return false;
            }
            yield* sql`
              UPDATE orchestration_v2_coordination_assignments
              SET status = ${status}, child_run_id = ${run.id}, result_text = NULL,
                  result_truncated = NULL, completed_at = NULL, acknowledged_at = NULL,
                  updated_at = ${at}
              WHERE assignment_id = ${assignmentId}`;
            yield* refreshOpen(row.child_thread_id);
            if (held) yield* recheckHeld(assignmentId, run);
            return false;
          }
          if (reopenable && row.child_run_id === run.id) return false;
          const result = yield* readRunResult(run);
          yield* sql`
            UPDATE orchestration_v2_coordination_assignments
            SET status = ${terminal}, child_run_id = ${run.id}, result_text = ${result.text},
                result_truncated = ${result.truncated ? 1 : 0}, completed_at = ${at}, updated_at = ${at}
            WHERE assignment_id = ${assignmentId}`;
          yield* refreshOpen(row.child_thread_id);
          for (const key of heldRechecks.keys()) {
            if (key.startsWith(`${assignmentId}:`)) heldRechecks.delete(key);
          }
          return true;
        }),
      )
      .pipe(
        Effect.flatMap((finished) => (finished ? deliverWithRetry(assignmentId) : Effect.void)),
      );

  const handleEvent = Effect.fn("CoordinationWorkService.handleEvent")(
    function* (event: OrchestrationV2DomainEvent) {
      if (event.type !== "run.created" && event.type !== "run.updated") return;
      const run = event.payload;
      const continued = continuedRunId(run);
      const rows = run.userMessageId.startsWith(ASSIGN_MESSAGE_PREFIX)
        ? yield* sql<{ assignment_id: string }>`
            SELECT assignment_id FROM orchestration_v2_coordination_assignments
            WHERE child_message_id = ${run.userMessageId} AND child_thread_id = ${run.threadId}`
        : yield* sql<{ assignment_id: string }>`
              SELECT assignment_id FROM orchestration_v2_coordination_assignments
              WHERE child_thread_id = ${run.threadId} AND child_run_id IN (${run.id}, ${continued ?? run.id})
                AND (status IN ('queued', 'running')
                  OR (status = 'interrupted' AND delivered_at IS NULL AND acknowledged_at IS NULL))`;
      const id = rows[0]?.assignment_id;
      if (id === undefined) return;
      yield* syncRun(id as CoordinationAssignmentId, run);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("tracking a coordination assignment failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Finishes what a restart cut short: runs that ended unseen, work never sent, and results owed
  // to a waking coordinator.
  const recover = Effect.fn("CoordinationWorkService.recover")(function* () {
    const open = yield* sql<AssignmentRow>`
      SELECT * FROM orchestration_v2_coordination_assignments
      WHERE status IN ('queued', 'running')
        OR (status = 'interrupted' AND delivered_at IS NULL AND acknowledged_at IS NULL)`;
    for (const row of open) {
      yield* Effect.gen(function* () {
        const { runs } = yield* projections.getThreadRecords(ThreadId.make(row.child_thread_id), [
          "runs",
        ]);
        const head =
          runs.find((candidate) => candidate.userMessageId === row.child_message_id) ??
          runs.find((candidate) => candidate.id === row.child_run_id);
        if (head !== undefined) {
          yield* syncRun(row.assignment_id as CoordinationAssignmentId, head, true);
        } else if (row.status === "queued") {
          yield* sendOrFail(row);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recovering a coordination assignment failed", {
            assignmentId: row.assignment_id,
            cause,
          }),
        ),
      );
    }
    const owed = yield* sql<{ assignment_id: string }>`
      SELECT a.assignment_id FROM orchestration_v2_coordination_assignments a
      JOIN orchestration_v2_coordination_settings s
        ON s.coordinator_thread_id = a.coordinator_thread_id
      WHERE s.wake_on_result = 1 AND a.completed_at IS NOT NULL AND a.delivered_at IS NULL
        AND a.acknowledged_at IS NULL
      ORDER BY a.completed_at`;
    for (const { assignment_id } of owed) {
      yield* deliverWithRetry(assignment_id as CoordinationAssignmentId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delivering a coordination result failed", {
            assignmentId: assignment_id,
            cause,
          }),
        ),
      );
    }
  });

  // Filled before events are followed, so a continuation run ending during recovery is not
  // filtered out before its thread is known to hold open work.
  const loadOpenChildren = sql<{ child_thread_id: string }>`
    SELECT DISTINCT child_thread_id FROM orchestration_v2_coordination_assignments
    WHERE (status IN ('queued', 'running'))
      OR (status = 'interrupted' AND delivered_at IS NULL AND acknowledged_at IS NULL)`.pipe(
    Effect.map((rows) => {
      for (const { child_thread_id } of rows) openChildren.add(child_thread_id);
    }),
  );

  const latestSequence = sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence FROM orchestration_events
      INDEXED BY idx_orchestration_events_application_sequence
    WHERE application_event_version = 2 AND aggregate_kind = 'thread'`.pipe(
    Effect.map((rows) => rows[0]?.sequence ?? 0),
  );

  const start = Effect.fn("CoordinationWorkService.start")(function* () {
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    const react = (event: OrchestrationV2DomainEvent) =>
      (event.type === "run.created" || event.type === "run.updated") &&
      (event.payload.userMessageId.startsWith(ASSIGN_MESSAGE_PREFIX) ||
        openChildren.has(event.threadId))
        ? reactions.run(
            // A busy coordinator's lock delays only its own results.
            event.threadId,
            handleEvent(event),
          )
        : Effect.void;
    yield* forkParked(
      Effect.gen(function* () {
        // Events after this point replay into the stream, so a run that ends while recovery
        // reads is seen by one of the two.
        yield* loadOpenChildren;
        const from = yield* latestSequence;
        yield* Effect.all(
          [
            recover(),
            Stream.runForEach(engine.streamDomainEventsFrom(from), react).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning("coordination event stream failed; following again", {
                  cause,
                }),
              ),
            ),
          ],
          { concurrency: 2, discard: true },
        );
      }).pipe(
        // A failed stream follows again from the latest event for an hour, and recovery covers
        // the gap; after that the next start does.
        Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 720 }),
        Effect.catchCause((cause) =>
          Effect.logWarning("coordination startup recovery failed", { cause }),
        ),
      ),
    );
  });

  const getWork: CoordinationWorkServiceShape["getWork"] = Effect.fn(
    "CoordinationWorkService.getWork",
  )(function* (threadId) {
    const rows = yield* sql<AssignmentRow>`
      SELECT * FROM orchestration_v2_coordination_assignments
      WHERE coordinator_thread_id = ${threadId} OR child_thread_id = ${threadId}
      ORDER BY created_at DESC, assignment_id DESC
      LIMIT ${COORDINATION_WORK_LIMIT + 1}`.pipe(failing("Could not read coordination work"));
    return {
      assignments: rows.slice(0, COORDINATION_WORK_LIMIT).map(toAssignment),
      settings: {
        coordinatorThreadId: threadId,
        wakeOnResult: yield* wakesOnResult(threadId).pipe(
          failing("Could not read coordination settings"),
        ),
      },
      truncated: rows.length > COORDINATION_WORK_LIMIT,
    };
  });

  const readAssignments: CoordinationWorkServiceShape["readAssignments"] = Effect.fn(
    "CoordinationWorkService.readAssignments",
  )(function* (ids) {
    const rows = yield* sql<AssignmentRow>`
      SELECT * FROM orchestration_v2_coordination_assignments
      WHERE assignment_id IN (SELECT value FROM json_each(${encodeIds(ids)}))
      ORDER BY created_at DESC, assignment_id DESC`.pipe(failing("Could not read the assignments"));
    return rows.map(toAssignment);
  });

  const unreadWork: CoordinationWorkServiceShape["unreadWork"] = Effect.fn(
    "CoordinationWorkService.unreadWork",
  )(function* (coordinatorThreadId, limit) {
    const rows = yield* sql<AssignmentRow>`
      SELECT * FROM orchestration_v2_coordination_assignments
      WHERE coordinator_thread_id = ${coordinatorThreadId}
        AND status IN ${sql.literal(FINISHED_STATUSES)} AND acknowledged_at IS NULL
      ORDER BY created_at DESC, assignment_id DESC
      LIMIT ${limit}`.pipe(failing("Could not read coordination work"));
    const [count] = yield* sql<{ total: number }>`
      SELECT COUNT(*) AS total FROM orchestration_v2_coordination_assignments
      WHERE coordinator_thread_id = ${coordinatorThreadId}
        AND status IN ${sql.literal(FINISHED_STATUSES)} AND acknowledged_at IS NULL`.pipe(
      failing("Could not read coordination work"),
    );
    return { assignments: rows.map(toAssignment), total: count?.total ?? rows.length };
  });

  const assign: CoordinationWorkServiceShape["assign"] = Effect.fn(
    "CoordinationWorkService.assign",
  )(function* (input) {
    const stored = yield* locks.withLock(
      input.assignmentId,
      Effect.gen(function* () {
        const existing = yield* selectOne(input.assignmentId);
        if (existing !== undefined) {
          if (
            existing.coordinator_thread_id !== input.coordinatorThreadId ||
            existing.child_thread_id !== input.childThreadId ||
            existing.instructions !== input.instructions
          ) {
            return yield* new OrchestrationV2CoordinationWorkError({
              reason: "conflict",
              message: `Assignment ${input.assignmentId} already exists with different details. Use a new assignmentId for different work, or retry with the same ones.`,
            });
          }
          return existing;
        }
        const [coordinator, child] = yield* Effect.all([
          projections.findThread(input.coordinatorThreadId),
          projections.findThread(input.childThreadId),
        ]);
        if (coordinator === null || child === null || coordinator.deletedAt !== null) {
          return yield* new OrchestrationV2CoordinationWorkError({
            reason: "missing",
            message: `Thread ${coordinator === null || coordinator.deletedAt !== null ? input.coordinatorThreadId : input.childThreadId} does not exist.`,
          });
        }
        const recorded = (yield* projections.getRecordedCoordinations([child.id])).get(child.id);
        const coordination = recorded === undefined ? child.coordination : recorded;
        if (coordination?.coordinatorThreadId !== coordinator.id) {
          return yield* new OrchestrationV2CoordinationWorkError({
            reason: "notCoordinated",
            message: `Thread ${child.id} is not directly under coordinator ${coordinator.id}, so it cannot be assigned work. Only threads one level below the coordinator qualify; ask the user to place it under this coordinator (Thread details, Coordination).`,
          });
        }
        const refused = childRefusal(child);
        if (refused !== undefined) return yield* refused;
        const at = yield* nowIso;
        yield* sql`
          INSERT INTO orchestration_v2_coordination_assignments (
            assignment_id, coordinator_thread_id, child_thread_id, instructions, status,
            created_by_actor, created_by_thread_id, child_message_id, created_at, updated_at
          ) VALUES (
            ${input.assignmentId}, ${coordinator.id}, ${child.id}, ${input.instructions}, 'queued',
            ${input.createdBy.actor}, ${input.createdBy.threadId ?? null},
            ${`${ASSIGN_MESSAGE_PREFIX}${input.assignmentId}`}, ${at}, ${at}
          )`;
        openChildren.add(child.id);
        const inserted = yield* selectOne(input.assignmentId);
        if (inserted === undefined) return yield* Effect.die("coordination assignment vanished");
        return inserted;
      }).pipe(failing("Could not save the assignment")),
    );
    // Only unsent work goes out; the command id makes a retry of a sent one a replay. A refusal
    // fails the row, and a transient failure leaves it queued for a retry.
    if (stored.status === "queued" && stored.child_run_id === null) {
      yield* sendOrFail(stored).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("sending coordination work failed", {
            assignmentId: stored.assignment_id,
            cause,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                unavailable(
                  `The assignment ${stored.assignment_id} is saved but could not be sent to the thread. Retry with the same assignmentId.`,
                ),
              ),
            ),
          ),
        ),
      );
    }
    return toAssignment(
      (yield* selectOne(stored.assignment_id).pipe(failing("Could not read the assignment"))) ??
        stored,
    );
  });

  const cancel: CoordinationWorkServiceShape["cancel"] = Effect.fn(
    "CoordinationWorkService.cancel",
  )(function* (ids) {
    const rows = yield* selectMany(ids).pipe(failing("Could not read the assignments"));
    const running = rows.filter((row) => row.status === "running");
    const refuseRunning = (running: ReadonlyArray<AssignmentRow>) =>
      new OrchestrationV2CoordinationWorkError({
        reason: "conflict",
        message: `Assignment ${running.map((row) => row.assignment_id).join(", ")} already started. Nothing was cancelled; stop the child thread instead.`,
      });
    if (running.length > 0) return yield* refuseRunning(running);
    const inFlight = rows.filter((row) => sending.has(row.assignment_id));
    if (inFlight.length > 0) {
      return yield* new OrchestrationV2CoordinationWorkError({
        reason: "conflict",
        message: `Assignment ${inFlight.map((row) => row.assignment_id).join(", ")} is being sent right now. Nothing was cancelled; try again in a moment.`,
      });
    }
    // Check every queued one first, so a request either cancels them all or none.
    const started: Array<AssignmentRow> = [];
    for (const row of rows) {
      if (row.status !== "queued") continue;
      const { runs } = yield* projections
        .getThreadRecords(ThreadId.make(row.child_thread_id), ["runs"])
        .pipe(failing("Could not read the assignments"));
      const run = runs.find((candidate) => candidate.userMessageId === row.child_message_id);
      if (run !== undefined && run.status !== "queued") started.push(row);
    }
    if (started.length > 0) return yield* refuseRunning(started);
    const out: Array<OrchestrationV2CoordinationAssignment> = [];
    for (const id of ids) {
      const row = yield* locks
        .withLock(
          id,
          Effect.gen(function* () {
            const current = yield* selectOne(id);
            if (current === undefined) return undefined;
            if (current.status === "running") return yield* refuseRunning([current]);
            if (current.status !== "queued") return current;
            const { runs } = yield* projections.getThreadRecords(
              ThreadId.make(current.child_thread_id),
              ["runs"],
            );
            const run = runs.find(
              (candidate) => candidate.userMessageId === current.child_message_id,
            );
            if (run !== undefined && run.status !== "queued") {
              return yield* refuseRunning([current]);
            }
            if (run !== undefined) {
              yield* engine.dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make(`server:coordination-cancel:${id}`),
                threadId: run.threadId,
                runId: run.id,
              });
            }
            const at = yield* nowIso;
            // The coordinator asked for this, so it neither wakes nor counts as unread.
            yield* sql`
              UPDATE orchestration_v2_coordination_assignments
              SET status = 'cancelled', completed_at = ${at}, delivered_at = ${at},
                  acknowledged_at = ${at}, updated_at = ${at}
              WHERE assignment_id = ${id} AND status = 'queued'`;
            yield* refreshOpen(current.child_thread_id);
            return yield* selectOne(id);
          }),
        )
        .pipe(failing(`Could not cancel ${id}`));
      if (row !== undefined) out.push(toAssignment(row));
    }
    return out;
  });

  const setSettings: CoordinationWorkServiceShape["setSettings"] = Effect.fn(
    "CoordinationWorkService.setSettings",
  )(function* (settings) {
    const coordinator = yield* projections
      .findThread(settings.coordinatorThreadId)
      .pipe(failing("Could not read the thread"));
    if (coordinator === null) {
      return yield* new OrchestrationV2CoordinationWorkError({
        reason: "missing",
        message: `Thread ${settings.coordinatorThreadId} does not exist.`,
      });
    }
    const at = yield* nowIso;
    yield* sql`
      INSERT INTO orchestration_v2_coordination_settings (coordinator_thread_id, wake_on_result, updated_at)
      VALUES (${settings.coordinatorThreadId}, ${settings.wakeOnResult ? 1 : 0}, ${at})
      ON CONFLICT (coordinator_thread_id)
      DO UPDATE SET wake_on_result = excluded.wake_on_result, updated_at = excluded.updated_at`.pipe(
      failing("Could not save the setting"),
    );
    // Results already owed go out now, so turning waking on never leaves a surprise for the next start.
    if (settings.wakeOnResult) {
      yield* background(
        sql<{ assignment_id: string }>`
          SELECT assignment_id FROM orchestration_v2_coordination_assignments
          WHERE coordinator_thread_id = ${settings.coordinatorThreadId}
            AND completed_at IS NOT NULL AND delivered_at IS NULL AND acknowledged_at IS NULL
          ORDER BY completed_at`.pipe(
          Effect.flatMap((owed) =>
            Effect.forEach(
              owed,
              ({ assignment_id }) => deliverWithRetry(assignment_id as CoordinationAssignmentId),
              { discard: true },
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("delivering owed coordination results failed", { cause }),
          ),
        ),
      );
    }
    return settings;
  });

  const deliverResults: CoordinationWorkServiceShape["deliverResults"] = Effect.fn(
    "CoordinationWorkService.deliverResults",
  )(function* (ids) {
    yield* selectMany(ids).pipe(failing("Could not read the assignments"));
    const out: Array<OrchestrationV2CoordinationAssignment> = [];
    for (const id of ids) {
      const delivered = yield* locks
        .withLock(
          id,
          Effect.gen(function* () {
            const row = yield* selectOne(id);
            return row === undefined ? undefined : yield* deliverLocked(row);
          }),
        )
        .pipe(failing(`Could not deliver result ${id}`));
      if (delivered !== undefined) out.push(toAssignment(delivered));
    }
    return out;
  });

  const acknowledgeResults: CoordinationWorkServiceShape["acknowledgeResults"] = Effect.fn(
    "CoordinationWorkService.acknowledgeResults",
  )(function* (ids) {
    yield* selectMany(ids).pipe(failing("Could not read the assignments"));
    const at = yield* nowIso;
    const out: Array<OrchestrationV2CoordinationAssignment> = [];
    for (const id of ids) {
      const row = yield* locks
        .withLock(
          id,
          Effect.gen(function* () {
            yield* sql`
              UPDATE orchestration_v2_coordination_assignments
              SET acknowledged_at = ${at}, updated_at = ${at}
              WHERE assignment_id = ${id} AND completed_at IS NOT NULL AND acknowledged_at IS NULL`;
            return yield* selectOne(id);
          }),
        )
        .pipe(failing(`Could not acknowledge result ${id}`));
      if (row !== undefined) out.push(toAssignment(row));
    }
    return out;
  });

  return {
    getWork,
    readAssignments,
    unreadWork,
    assign,
    cancel,
    setSettings,
    deliverResults,
    acknowledgeResults,
    start,
    handleEvent,
    recover,
    idle,
  };
});

export const layer = Layer.effect(
  CoordinationWorkService,
  Effect.gen(function* () {
    const service = yield* make;
    yield* service.start();
    return service;
  }),
);
