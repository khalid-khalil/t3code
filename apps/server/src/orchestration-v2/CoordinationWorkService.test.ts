import { assert, it } from "@effect/vitest";
import {
  CommandId,
  CoordinationAssignmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  COORDINATION_RESULT_MAX_CHARS,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CoordinationWorkService from "./CoordinationWorkService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for coordination work"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerWorktreeRestore = Layer.succeed(ThreadWorktreeRestore, {
  restore: () => Effect.void,
  restoreLeased: () => Effect.void,
  markSetupPending: () => Effect.void,
  pendingSetup: () => Effect.undefined,
  setupDone: () => Effect.void,
  runSetupOnce: (_path, setup) => setup,
});
const layerTest = Layer.mergeAll(
  layerDatabase,
  layerWorktreeRestore,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "coordination-work" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const projectId = ProjectId.make("project:coordination-work");
const t = (key: string) => ThreadId.make(`thread:coordination-work:${key}`);
const assignmentId = (key: string) => CoordinationAssignmentId.make(`assignment:${key}`);

// A coordinator `lead`, its direct threads `a` and `b`, `a`'s own thread `deep`, and `stray`,
// which another coordinator `other` leads.
const makeSetup = (
  wrapEngine: (
    engine: Orchestrator.OrchestratorV2["Service"],
  ) => Orchestrator.OrchestratorV2["Service"] = (engine) => engine,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const service = yield* CoordinationWorkService.make.pipe(
      Effect.provideService(Orchestrator.OrchestratorV2, wrapEngine(orchestrator)),
    );
    for (const key of ["lead", "a", "b", "deep", "other", "stray"]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${key}`),
        threadId: t(key),
        projectId,
        title: `Synthetic ${key}`,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    const link = (child: string, coordinator: string) =>
      orchestrator.dispatch({
        type: "thread.coordination.apply",
        commandId: CommandId.make(`link:${child}`),
        threadId: t(child),
        changes: [
          {
            threadId: t(child),
            coordinatorThreadId: t(coordinator),
            expectedCoordinatorThreadId: null,
          },
        ],
      });
    yield* link("a", "lead");
    yield* link("b", "lead");
    yield* link("deep", "a");
    yield* link("stray", "other");

    const assign = (key: string, child = "a", instructions = "Summarize the module.") =>
      service.assign({
        assignmentId: assignmentId(key),
        coordinatorThreadId: t("lead"),
        childThreadId: t(child),
        instructions,
        createdBy: { actor: "user" },
      });
    const messagesOf = (threadId: ThreadId) =>
      Effect.map(projections.getThreadProjection(threadId), (projection) => projection.messages);
    const sentMessages = (threadId: ThreadId, prefix: string) =>
      Effect.map(messagesOf(threadId), (messages) =>
        messages.filter((message) => message.id.startsWith(prefix)),
      );
    const runFor = (child: string, messageId: string) =>
      Effect.map(projections.getThreadRecords(t(child), ["runs"]), ({ runs }) =>
        runs.find((run) => run.userMessageId === messageId),
      );
    // Ends the child's run as a provider would, with an optional assistant reply, and tells the
    // service as its event stream would.
    const endRun = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      key: string,
      status: OrchestrationV2Run["status"],
      reply?: string,
      deliverEvent = true,
    ) {
      const now = yield* DateTime.now;
      if (reply !== undefined) {
        yield* projections.apply({
          id: EventId.make(`event:reply:${key}:${run.id}`),
          type: "message.updated",
          threadId: run.threadId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:reply:${key}:${run.id}`),
            threadId: run.threadId,
            runId: run.id,
            nodeId: NodeId.make(`node:reply:${key}:${run.id}`),
            createdBy: "agent",
            creationSource: "server",
            role: "assistant",
            text: reply,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const ended = { ...run, status, completedAt: now };
      const event = {
        id: EventId.make(`event:run:${key}:${run.id}:${status}`),
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: ended,
      } satisfies OrchestrationV2DomainEvent;
      yield* projections.apply(event);
      if (deliverEvent) yield* service.handleEvent(event);
      return ended;
    });
    // Ends the child's run as a provider would, with an optional assistant reply, and tells the
    // service as its event stream would.
    const finish = Effect.fnUntraced(function* (
      child: string,
      key: string,
      status: OrchestrationV2Run["status"],
      reply?: string,
    ) {
      const run = yield* runFor(child, `message:coordination-assign:${assignmentId(key)}`);
      if (run === undefined) return yield* Effect.die("the assignment has no run");
      return yield* endRun(run, key, status, reply);
    });
    // A run that continues `from`, in the same thread, with its own message.
    const continuation = Effect.fnUntraced(function* (
      from: OrchestrationV2Run,
      key: string,
      kind: "restart" | "manual" | "usageLimit",
      status: OrchestrationV2Run["status"] = "running",
      announce = true,
    ) {
      const now = yield* DateTime.now;
      const {
        restartContinuationOfRunId: _restart,
        manualContinuationOfRunId: _manual,
        usageLimitContinuationOfRunId: _usageLimit,
        ...base
      } = from;
      const run = {
        ...base,
        id: RunId.make(`run:continuation:${key}:${from.id}`),
        ordinal: from.ordinal + 1,
        userMessageId: MessageId.make(`message:continuation:${key}:${from.id}`),
        status,
        startedAt: now,
        completedAt: null,
        ...(kind === "restart" ? { restartContinuationOfRunId: from.id } : {}),
        ...(kind === "manual" ? { manualContinuationOfRunId: from.id } : {}),
        ...(kind === "usageLimit" ? { usageLimitContinuationOfRunId: from.id } : {}),
      } satisfies OrchestrationV2Run;
      const event = {
        id: EventId.make(`event:continuation:${key}:${run.id}`),
        type: "run.created",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: run,
      } satisfies OrchestrationV2DomainEvent;
      yield* projections.apply(event);
      if (announce) yield* service.handleEvent(event);
      return run;
    });
    const wake = (coordinator: string, wakeOnResult: boolean) =>
      service.setSettings({ coordinatorThreadId: t(coordinator), wakeOnResult });
    const rowOf = (key: string) =>
      Effect.map(service.getWork(t("lead")), ({ assignments }) =>
        assignments.find((assignment) => assignment.id === assignmentId(key)),
      );
    return {
      orchestrator,
      projections,
      service,
      assign,
      messagesOf,
      sentMessages,
      runFor,
      finish,
      endRun,
      continuation,
      wake,
      rowOf,
    };
  });
const setup = makeSetup();

const assignPrefix = (key: string) => `message:coordination-assign:${assignmentId(key)}`;
const resultPrefix = (key: string) => `message:coordination-result:${assignmentId(key)}`;

it.effect("assigns work to a direct thread as one queued message", () =>
  Effect.gen(function* () {
    const { assign, sentMessages, runFor, service } = yield* setup;
    const assignment = yield* assign("happy");
    assert.equal(assignment.status, "queued");
    assert.equal(assignment.result, null);
    assert.equal(assignment.deliveredAt, null);
    assert.deepEqual(assignment.createdBy, { actor: "user" });
    const [message] = yield* sentMessages(t("a"), assignPrefix("happy"));
    assert.equal(message?.id, assignPrefix("happy"));
    assert.include(message?.text ?? "", "Summarize the module.");
    assert.include(message?.text ?? "", t("lead"));
    assert.deepEqual(message?.notification?.source, {
      kind: "coordination",
      assignmentIds: [assignmentId("happy")],
    });
    assert.equal(message?.notification?.summary, "Work from Synthetic lead");
    assert.equal((yield* runFor("a", assignPrefix("happy")))?.status !== undefined, true);
    const work = yield* service.getWork(t("a"));
    assert.deepEqual(
      work.assignments.map((row) => row.id),
      [assignmentId("happy")],
      "the child reads it too",
    );
    assert.isFalse(work.settings.wakeOnResult, "waking is off by default");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retries with the same id send once, and refuses the same id with other details", () =>
  Effect.gen(function* () {
    const { assign, sentMessages, service } = yield* setup;
    const first = yield* assign("retry");
    const second = yield* assign("retry");
    assert.deepEqual(second, first);
    assert.lengthOf(yield* sentMessages(t("a"), assignPrefix("retry")), 1);
    const differentText = yield* assign("retry", "a", "Something else.").pipe(Effect.flip);
    assert.equal(differentText.reason, "conflict");
    const differentChild = yield* assign("retry", "b").pipe(Effect.flip);
    assert.equal(differentChild.reason, "conflict");
    assert.lengthOf((yield* service.getWork(t("lead"))).assignments, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses threads that are not directly under the coordinator", () =>
  Effect.gen(function* () {
    const { assign, service, sentMessages } = yield* setup;
    const grandChild = yield* assign("deep", "deep").pipe(Effect.flip);
    assert.equal(grandChild.reason, "notCoordinated");
    const elsewhere = yield* assign("stray", "stray").pipe(Effect.flip);
    assert.equal(elsewhere.reason, "notCoordinated");
    const unlinked = yield* assign("self", "lead").pipe(Effect.flip);
    assert.equal(unlinked.reason, "notCoordinated");
    const missing = yield* service
      .assign({
        assignmentId: assignmentId("ghost"),
        coordinatorThreadId: t("lead"),
        childThreadId: t("ghost"),
        instructions: "Hello",
        createdBy: { actor: "agent", threadId: t("lead") },
      })
      .pipe(Effect.flip);
    assert.equal(missing.reason, "missing");
    assert.lengthOf((yield* service.getWork(t("lead"))).assignments, 0);
    assert.lengthOf(yield* sentMessages(t("deep"), "message:coordination-assign:"), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("captures the run's last reply as the result, capped with a truncation flag", () =>
  Effect.gen(function* () {
    const { assign, finish, rowOf, service, orchestrator } = yield* setup;
    yield* assign("done");
    yield* assign("long", "b");
    yield* assign("failed");
    yield* assign("rolled", "b");
    assert.equal((yield* rowOf("done"))?.status, "queued");

    yield* finish("a", "done", "completed", "All done.");
    const done = yield* rowOf("done");
    assert.equal(done?.status, "completed");
    assert.deepEqual(done?.result, { text: "All done.", truncated: false });
    assert.isString(done?.completedAt);
    assert.isNotNull(done?.childRunId);
    assert.isNull(done?.deliveredAt, "waking is off, so the result waits");

    yield* finish("b", "long", "completed", "x".repeat(COORDINATION_RESULT_MAX_CHARS + 50));
    const long = yield* rowOf("long");
    assert.equal(long?.result?.text.length, COORDINATION_RESULT_MAX_CHARS);
    assert.isTrue(long?.result?.truncated);

    yield* finish("a", "failed", "failed");
    assert.equal((yield* rowOf("failed"))?.status, "failed");
    yield* finish("b", "rolled", "rolled_back");
    assert.equal((yield* rowOf("rolled"))?.status, "cancelled");

    // A later event for a finished assignment changes nothing.
    const before = yield* rowOf("done");
    yield* finish("a", "done", "failed");
    assert.deepEqual(yield* rowOf("done"), before);
    assert.isDefined(orchestrator);
    assert.lengthOf((yield* service.getWork(t("lead"))).assignments, 4);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("marks work running while the child's run is active", () =>
  Effect.gen(function* () {
    const { assign, runFor, projections, service, rowOf } = yield* setup;
    yield* assign("live");
    const run = yield* runFor("a", assignPrefix("live"));
    if (run === undefined) return yield* Effect.die("no run");
    const now = yield* DateTime.now;
    const event = {
      id: EventId.make("event:live"),
      type: "run.updated",
      threadId: t("a"),
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* projections.apply(event);
    yield* service.handleEvent(event);
    const row = yield* rowOf("live");
    assert.equal(row?.status, "running");
    assert.equal(row?.childRunId, run.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("with waking off a result is not delivered, and deliverResults sends it once", () =>
  Effect.gen(function* () {
    const { assign, finish, sentMessages, service, rowOf } = yield* setup;
    yield* assign("held");
    yield* finish("a", "held", "completed", "Held result.");
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("held")), 0);

    const [delivered] = yield* service.deliverResults([assignmentId("held")]);
    assert.isString(delivered?.deliveredAt);
    const [message] = yield* sentMessages(t("lead"), resultPrefix("held"));
    assert.include(message?.text ?? "", "Held result.");
    assert.include(message?.text ?? "", t("a"));
    assert.equal(message?.notification?.outcome, "completed");
    assert.deepEqual(message?.notification?.source, {
      kind: "coordination",
      assignmentIds: [assignmentId("held")],
      childThreadId: t("a"),
    });

    yield* service.deliverResults([assignmentId("held")]);
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("held")), 1);
    assert.equal((yield* rowOf("held"))?.deliveredAt, delivered?.deliveredAt);

    const unknown = yield* service.deliverResults([assignmentId("nothing")]).pipe(Effect.flip);
    assert.equal(unknown.reason, "missing");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("with waking on, a result is sent to the coordinator exactly once", () =>
  Effect.gen(function* () {
    const { assign, finish, sentMessages, wake, rowOf, service } = yield* setup;
    assert.deepEqual(yield* wake("lead", true), {
      coordinatorThreadId: t("lead"),
      wakeOnResult: true,
    });
    assert.isTrue((yield* service.getWork(t("lead"))).settings.wakeOnResult);
    yield* assign("woken");
    const run = yield* finish("a", "woken", "completed", "Woken result.");
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("woken")), 1);
    assert.isString((yield* rowOf("woken"))?.deliveredAt);

    // The same event again, and an explicit delivery, add nothing.
    yield* service.handleEvent({
      id: EventId.make("event:again"),
      type: "run.updated",
      threadId: t("a"),
      runId: run.id,
      occurredAt: run.completedAt!,
      payload: run,
    });
    yield* service.deliverResults([assignmentId("woken")]);
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("woken")), 1);

    yield* wake("lead", false);
    assert.isFalse((yield* service.getWork(t("lead"))).settings.wakeOnResult);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("queues a result after a busy coordinator's turn instead of interrupting it", () =>
  Effect.gen(function* () {
    const { assign, finish, wake, orchestrator, projections } = yield* setup;
    yield* wake("lead", true);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("lead:busy"),
      threadId: t("lead"),
      messageId: MessageId.make("message:lead:busy"),
      text: "Keep working.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const busy = (yield* projections.getThreadRecords(t("lead"), ["runs"])).runs[0]!;
    yield* assign("queued-wake");
    yield* finish("a", "queued-wake", "completed", "Result for a busy coordinator.");
    const { runs, messages } = yield* projections.getThreadProjection(t("lead"));
    assert.lengthOf(runs, 2);
    const woken = runs.find((run) => run.userMessageId === resultPrefix("queued-wake"));
    assert.equal(woken?.status, "queued", "it waits for the active turn");
    assert.equal(woken?.steerWhenReadyRunId, undefined);
    assert.equal(runs.find((run) => run.id === busy.id)?.status, busy.status);
    assert.isTrue(messages.some((message) => message.id === resultPrefix("queued-wake")));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("acknowledges finished results and leaves open work alone", () =>
  Effect.gen(function* () {
    const { assign, finish, service, rowOf } = yield* setup;
    yield* assign("read");
    yield* assign("open", "b");
    yield* finish("a", "read", "completed", "Read me.");
    const [acknowledged] = yield* service.acknowledgeResults([assignmentId("read")]);
    assert.isString(acknowledged?.acknowledgedAt);
    const again = yield* service.acknowledgeResults([assignmentId("read")]);
    assert.equal(again[0]?.acknowledgedAt, acknowledged?.acknowledgedAt);
    const [open] = yield* service.acknowledgeResults([assignmentId("open")]);
    assert.isNull(open?.acknowledgedAt);
    assert.isNull((yield* rowOf("open"))?.acknowledgedAt);
    const unknown = yield* service.acknowledgeResults([assignmentId("nothing")]).pipe(Effect.flip);
    assert.equal(unknown.reason, "missing");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settings need an existing coordinator", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const missing = yield* service
      .setSettings({ coordinatorThreadId: t("ghost"), wakeOnResult: true })
      .pipe(Effect.flip);
    assert.equal(missing.reason, "missing");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "after a restart finishes runs that ended unseen and delivers only where waking is on",
  () =>
    Effect.gen(function* () {
      const first = yield* setup;
      const { assign, projections, sentMessages, wake } = first;
      yield* wake("lead", true);
      yield* assign("ended-on");
      yield* assign("ended-off", "b");
      // These runs end while no service is following them: only the projection hears of it.
      for (const [child, key] of [
        ["a", "ended-on"],
        ["b", "ended-off"],
      ] as const) {
        const run = yield* first.runFor(child, assignPrefix(key));
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make(`event:unseen:${key}`),
          type: "run.updated",
          threadId: t(child),
          runId: run!.id,
          occurredAt: now,
          payload: { ...run!, status: "completed", completedAt: now },
        });
      }
      // The coordinator that does not wake is a different one: move `b`'s work under `other`.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_coordination_assignments
      SET coordinator_thread_id = ${t("other")} WHERE assignment_id = ${assignmentId("ended-off")}`;

      // A new service instance, as after a restart, finds both finished and sends only the owed one.
      const restarted = yield* CoordinationWorkService.make;
      yield* restarted.recover();
      const lead = yield* restarted.getWork(t("lead"));
      assert.equal(lead.assignments[0]?.status, "completed");
      assert.isString(lead.assignments[0]?.deliveredAt);
      assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("ended-on")), 1);
      const other = yield* restarted.getWork(t("other"));
      assert.equal(other.assignments[0]?.status, "completed");
      assert.isNull(other.assignments[0]?.deliveredAt);
      assert.lengthOf(yield* sentMessages(t("other"), resultPrefix("ended-off")), 0);

      // Recovering again changes nothing.
      yield* restarted.recover();
      assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("ended-on")), 1);
    }).pipe(Effect.provide(layerTest)),
);

const withDispatch =
  (
    intercept: (
      command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error> | undefined,
  ) =>
  (engine: Orchestrator.OrchestratorV2["Service"]): Orchestrator.OrchestratorV2["Service"] => ({
    ...engine,
    dispatch: (command) =>
      intercept(command)?.pipe(Effect.andThen(engine.dispatch(command))) ??
      engine.dispatch(command),
  });

const flakyAt = (prefix: string, failures: number) => {
  const state = { attempts: 0, failures };
  const wrap = withDispatch((command) => {
    if (!command.commandId.startsWith(prefix)) return undefined;
    state.attempts += 1;
    return state.attempts <= state.failures
      ? Effect.fail(
          new Orchestrator.OrchestratorProjectionError({
            threadId: t("lead"),
            cause: "synthetic storage failure",
          }),
        )
      : Effect.void;
  });
  return { state, wrap };
};

const busy = Effect.fnUntraced(function* (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  child: string,
) {
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${child}:busy`),
    threadId: t(child),
    messageId: MessageId.make(`message:${child}:busy`),
    text: "Keep working.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

it.effect("refuses archived and deleted children and records the coordinator as the sender", () =>
  Effect.gen(function* () {
    const { assign, orchestrator, sentMessages, service } = yield* setup;
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:b"),
      threadId: t("b"),
    });
    const archived = yield* assign("archived", "b").pipe(Effect.flip);
    assert.equal(archived.reason, "notPermitted");
    assert.include(archived.message, "archived");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete:a"),
      threadId: t("a"),
    });
    const deleted = yield* assign("deleted", "a").pipe(Effect.flip);
    assert.equal(deleted.reason, "missing");
    assert.lengthOf((yield* service.getWork(t("lead"))).assignments, 0);
    assert.lengthOf(yield* sentMessages(t("b"), "message:coordination-assign:"), 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records the coordinator as the sender of work", () =>
  Effect.gen(function* () {
    const { assign, sentMessages } = yield* setup;
    yield* assign("sender");
    const [message] = yield* sentMessages(t("a"), assignPrefix("sender"));
    assert.equal(message?.senderThreadId, t("lead"));
    assert.equal(message?.createdBy, "agent");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("fails work the child refuses, and keeps work a transient failure interrupted", () =>
  Effect.gen(function* () {
    const refused = yield* makeSetup(
      withDispatch((command) =>
        command.commandId.startsWith("server:coordination-assign:")
          ? Effect.fail(
              new Orchestrator.OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "This thread is at its mode limit.",
              }),
            )
          : undefined,
      ),
    );
    yield* refused.wake("lead", true);
    const failed = yield* refused.assign("refused");
    assert.equal(failed.status, "failed");
    assert.equal(failed.result?.text, "This thread is at its mode limit.");
    assert.isString(failed.completedAt);
    assert.isString(failed.deliveredAt, "the caller already knows, so nothing wakes");
    assert.lengthOf(yield* refused.sentMessages(t("lead"), "message:coordination-result:"), 0);
    // A retry with the same id returns the failed row without sending again.
    assert.equal((yield* refused.assign("refused")).status, "failed");

    const flaky = flakyAt("server:coordination-assign:", 1);
    const transient = yield* makeSetup(flaky.wrap);
    const error = yield* transient.assign("transient", "b").pipe(Effect.flip);
    assert.equal(error.reason, "unavailable");
    const queued = yield* transient.rowOf("transient");
    assert.equal(queued?.status, "queued", "a transient failure does not fail the work");
    assert.lengthOf(yield* transient.sentMessages(t("b"), assignPrefix("transient")), 0);
    // Recovery sends what never went out; its command id keeps a second pass a replay.
    const restarted = yield* CoordinationWorkService.make;
    yield* restarted.recover();
    yield* restarted.recover();
    assert.lengthOf(yield* transient.sentMessages(t("b"), assignPrefix("transient")), 1);
    assert.isDefined(yield* transient.runFor("b", assignPrefix("transient")));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels queued work and its queued run, refuses running work, and is idempotent", () =>
  Effect.gen(function* () {
    const { assign, orchestrator, rowOf, runFor, service, projections, finish } = yield* setup;
    yield* busy(orchestrator, "a");
    yield* assign("waiting");
    const queued = yield* runFor("a", assignPrefix("waiting"));
    assert.equal(queued?.status, "queued", "the busy child holds it back");
    const [cancelled] = yield* service.cancel([assignmentId("waiting")]);
    assert.equal(cancelled?.status, "cancelled");
    assert.isString(cancelled?.acknowledgedAt, "a cancelled assignment is not unread");
    assert.equal((yield* runFor("a", assignPrefix("waiting")))?.status, "cancelled");
    const again = yield* service.cancel([assignmentId("waiting")]);
    assert.deepEqual(again, [cancelled!]);

    // Work that never reached the child cancels without a run.
    const unsent = yield* makeSetup(flakyAt("server:coordination-assign:", 1).wrap);
    yield* unsent.assign("unsent", "b").pipe(Effect.flip);
    assert.equal((yield* rowOf("unsent"))?.status, "queued");
    assert.equal((yield* unsent.service.cancel([assignmentId("unsent")]))[0]?.status, "cancelled");

    // Started work is refused as a whole.
    yield* assign("started", "b");
    const run = yield* runFor("b", assignPrefix("started"));
    const now = yield* DateTime.now;
    const event = {
      id: EventId.make("event:started"),
      type: "run.updated",
      threadId: t("b"),
      runId: run!.id,
      occurredAt: now,
      payload: { ...run!, status: "running", startedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* projections.apply(event);
    yield* service.handleEvent(event);
    yield* assign("other");
    const refused = yield* service
      .cancel([assignmentId("other"), assignmentId("started")])
      .pipe(Effect.flip);
    assert.equal(refused.reason, "conflict");
    assert.include(refused.message, "stop the child thread");
    assert.notEqual((yield* rowOf("other"))?.status, "cancelled");

    // Finished work is returned as it is.
    yield* finish("b", "started", "completed", "Done.");
    assert.equal((yield* service.cancel([assignmentId("started")]))[0]?.status, "completed");
    const missing = yield* service.cancel([assignmentId("nothing")]).pipe(Effect.flip);
    assert.equal(missing.reason, "missing");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels all or none when one child already started without the row knowing", () =>
  Effect.gen(function* () {
    const { assign, orchestrator, rowOf, runFor, service, projections } = yield* setup;
    yield* busy(orchestrator, "a");
    yield* assign("waiting");
    yield* assign("late", "b");
    const run = yield* runFor("b", assignPrefix("late"));
    const now = yield* DateTime.now;
    // The run started, but the service has not seen the event yet.
    yield* projections.apply({
      id: EventId.make("event:late-started"),
      type: "run.updated",
      threadId: t("b"),
      runId: run!.id,
      occurredAt: now,
      payload: { ...run!, status: "running", startedAt: now },
    } satisfies OrchestrationV2DomainEvent);
    const refused = yield* service
      .cancel([assignmentId("waiting"), assignmentId("late")])
      .pipe(Effect.flip);
    assert.equal(refused.reason, "conflict");
    assert.equal(
      (yield* rowOf("waiting"))?.status,
      "queued",
      "nothing in the request was cancelled",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stops owing a result to a deleted coordinator instead of retrying", () =>
  Effect.gen(function* () {
    const { assign, finish, orchestrator, sentMessages, service, rowOf } = yield* setup;
    yield* assign("orphaned");
    yield* finish("a", "orphaned", "completed", "Nobody to tell.");
    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete:lead"),
      threadId: t("lead"),
    });
    const [row] = yield* service.deliverResults([assignmentId("orphaned")]);
    assert.isString(row?.deliveredAt);
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("orphaned")), 0);
    assert.isString((yield* rowOf("orphaned"))?.deliveredAt);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("turning waking on delivers results already owed once, and a restart adds nothing", () =>
  Effect.gen(function* () {
    const { assign, finish, sentMessages, wake, rowOf, service } = yield* setup;
    yield* assign("owed");
    yield* assign("read", "b");
    yield* finish("a", "owed", "completed", "Owed result.");
    yield* finish("b", "read", "completed", "Read already.");
    yield* service.acknowledgeResults([assignmentId("read")]);
    assert.isNull((yield* rowOf("owed"))?.deliveredAt);

    yield* wake("lead", true);
    yield* service.idle;
    assert.isString((yield* rowOf("owed"))?.deliveredAt);
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("owed")), 1);
    assert.lengthOf(
      yield* sentMessages(t("lead"), resultPrefix("read")),
      0,
      "an acknowledged result is not owed",
    );
    yield* wake("lead", true);
    yield* service.idle;
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("owed")), 1);

    const restarted = yield* CoordinationWorkService.make;
    yield* restarted.recover();
    assert.lengthOf(yield* sentMessages(t("lead"), resultPrefix("owed")), 1);
    assert.lengthOf(yield* sentMessages(t("lead"), "message:coordination-result:"), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retries a failed delivery with backoff, a bounded number of times", () =>
  Effect.gen(function* () {
    const once = flakyAt("server:coordination-result:", 1);
    const first = yield* makeSetup(once.wrap);
    yield* first.wake("lead", true);
    yield* first.assign("retry-once");
    yield* first.finish("a", "retry-once", "completed", "Retried.");
    assert.isNull((yield* first.rowOf("retry-once"))?.deliveredAt);
    yield* Effect.yieldNow;
    for (let step = 0; step < 4; step++) yield* TestClock.adjust("2 seconds");
    yield* first.service.idle;
    assert.isString((yield* first.rowOf("retry-once"))?.deliveredAt);
    assert.lengthOf(yield* first.sentMessages(t("lead"), resultPrefix("retry-once")), 1);
    assert.equal(once.state.attempts, 2);

    const never = flakyAt("server:coordination-result:", 1_000);
    const second = yield* makeSetup(never.wrap);
    yield* second.assign("retry-never", "b");
    yield* second.finish("b", "retry-never", "completed", "Stuck.");
    yield* Effect.yieldNow;
    for (let step = 0; step < 30; step++) yield* TestClock.adjust("2 seconds");
    yield* second.service.idle;
    assert.equal(never.state.attempts, 6, "one attempt in line, then four retries after the first");
    assert.isNull((yield* second.rowOf("retry-never"))?.deliveredAt);
    // Startup recovery picks it up.
    const restarted = yield* CoordinationWorkService.make;
    yield* restarted.recover();
    assert.lengthOf(yield* second.sentMessages(t("lead"), resultPrefix("retry-never")), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps work running through a restart continuation and delivers the final reply once",
  () =>
    Effect.gen(function* () {
      const s = yield* makeSetup((engine) => ({
        ...engine,
        restartContinuationPending: () => Effect.succeed(true),
      }));
      yield* s.wake("lead", true);
      yield* s.assign("cont");
      const interrupted = yield* s.finish("a", "cont", "interrupted", "Partial.");
      const held = yield* s.rowOf("cont");
      assert.equal(held?.status, "running", "a continuation is coming");
      assert.equal(held?.childRunId, interrupted.id);
      assert.isNull(held?.deliveredAt);
      assert.lengthOf(yield* s.sentMessages(t("lead"), resultPrefix("cont")), 0);

      const next = yield* s.continuation(interrupted, "c1", "restart");
      const moved = yield* s.rowOf("cont");
      assert.equal(moved?.status, "running");
      assert.equal(moved?.childRunId, next.id);
      yield* s.endRun(next, "c1", "completed", "Final answer.");
      const done = yield* s.rowOf("cont");
      assert.equal(done?.status, "completed");
      assert.deepEqual(done?.result, { text: "Final answer.", truncated: false });
      assert.equal(done?.childRunId, next.id);
      const sent = yield* s.sentMessages(t("lead"), resultPrefix("cont"));
      assert.lengthOf(sent, 1);
      assert.include(sent[0]?.text ?? "", "Final answer.");
      assert.notInclude(sent[0]?.text ?? "", "Partial.");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("finishes held work on a later look when the continuation never comes", () =>
  Effect.gen(function* () {
    let pending = true;
    const s = yield* makeSetup((engine) => ({
      ...engine,
      restartContinuationPending: () => Effect.sync(() => pending),
    }));
    yield* s.wake("lead", true);
    yield* s.assign("abandoned");
    yield* s.finish("a", "abandoned", "interrupted", "Partial.");
    assert.equal((yield* s.rowOf("abandoned"))?.status, "running", "held for a continuation");
    pending = false;
    for (let step = 0; step < 6; step++) yield* TestClock.adjust("1 minute");
    const row = yield* s.rowOf("abandoned");
    assert.equal(row?.status, "interrupted", "a later look sees no continuation is coming");
    assert.lengthOf(yield* s.sentMessages(t("lead"), resultPrefix("abandoned")), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("follows a continuation that already exists when the first run ends", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    yield* s.assign("exists");
    const first = yield* s.runFor("a", assignPrefix("exists"));
    const next = yield* s.continuation(first!, "e1", "restart", "running", false);
    yield* s.finish("a", "exists", "interrupted");
    const row = yield* s.rowOf("exists");
    assert.equal(row?.status, "running");
    assert.equal(row?.childRunId, next.id);
    yield* s.endRun(next, "e1", "completed", "After the restart.");
    assert.equal((yield* s.rowOf("exists"))?.result?.text, "After the restart.");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reopens interrupted work a later continuation picks up, until it was sent", () =>
  Effect.gen(function* () {
    const s = yield* setup;
    for (const kind of ["manual", "usageLimit"] as const) {
      yield* s.assign(kind, kind === "manual" ? "a" : "b");
      const child = kind === "manual" ? "a" : "b";
      const interrupted = yield* s.finish(child, kind, "interrupted", "Stopped.");
      assert.equal((yield* s.rowOf(kind))?.status, "interrupted");
      const next = yield* s.continuation(interrupted, `later-${kind}`, kind);
      const reopened = yield* s.rowOf(kind);
      assert.equal(reopened?.status, "running");
      assert.isNull(reopened?.result);
      assert.isNull(reopened?.completedAt);
      yield* s.endRun(next, `later-${kind}`, "completed", `Finished ${kind}.`);
      assert.equal((yield* s.rowOf(kind))?.result?.text, `Finished ${kind}.`);
    }

    // With waking on the interrupted result went out already, so it stays final.
    yield* s.wake("lead", true);
    yield* s.assign("sent", "a");
    const interrupted = yield* s.finish("a", "sent", "interrupted", "Stopped.");
    assert.isString((yield* s.rowOf("sent"))?.deliveredAt);
    yield* s.continuation(interrupted, "too-late", "manual");
    assert.equal((yield* s.rowOf("sent"))?.status, "interrupted");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("after a restart follows a continuation chain to the run that ended last", () =>
  Effect.gen(function* () {
    const first = yield* setup;
    const { projections } = first;
    yield* first.wake("lead", true);
    yield* first.assign("chain");
    const head = yield* first.runFor("a", assignPrefix("chain"));
    // None of this reaches a service: only the projection hears of it.
    const interrupted = yield* first.endRun(head!, "chain", "interrupted", "Cut short.", false);
    const next = yield* first.continuation(interrupted, "k1", "restart", "running", false);
    const second = yield* first.endRun(next, "k1", "interrupted", "Cut short again.", false);
    const last = yield* first.continuation(second, "k2", "usageLimit", "running", false);
    yield* first.endRun(last, "k2", "completed", "The end.", false);
    assert.isDefined(yield* projections.getThreadRecords(t("a"), ["runs"]));

    const restarted = yield* CoordinationWorkService.make;
    yield* restarted.recover();
    const row = (yield* restarted.getWork(t("lead"))).assignments[0];
    assert.equal(row?.status, "completed");
    assert.deepEqual(row?.result, { text: "The end.", truncated: false });
    assert.equal(row?.childRunId, last.id);
    const sent = yield* first.sentMessages(t("lead"), resultPrefix("chain"));
    assert.lengthOf(sent, 1);
    yield* restarted.recover();
    assert.lengthOf(yield* first.sentMessages(t("lead"), resultPrefix("chain")), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads ids and unread results past the work window", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    for (let index = 0; index < 250; index++) {
      const id = assignmentId(`bulk-${String(index).padStart(3, "0")}`);
      const at = `2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`;
      yield* sql`INSERT INTO orchestration_v2_coordination_assignments (
          assignment_id, coordinator_thread_id, child_thread_id, instructions, status,
          created_by_actor, child_message_id, completed_at, created_at, updated_at
        ) VALUES (${id}, ${t("lead")}, ${t("a")}, 'Bulk work', 'completed', 'user',
          ${`message:coordination-assign:${id}`}, ${at}, ${at}, ${at})`;
    }
    const work = yield* service.getWork(t("lead"));
    assert.isTrue(work.truncated);
    assert.lengthOf(work.assignments, 200);
    const oldest = yield* service.readAssignments([assignmentId("bulk-000"), assignmentId("nope")]);
    assert.deepEqual(
      oldest.map((row) => row.id),
      [assignmentId("bulk-000")],
    );
    const unread = yield* service.unreadWork(t("lead"), 5);
    assert.equal(unread.total, 250);
    assert.lengthOf(unread.assignments, 5);
    yield* service.acknowledgeResults([assignmentId("bulk-000")]);
    assert.equal((yield* service.unreadWork(t("lead"), 5)).total, 249);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovery queries use the partial indexes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = (query: string) =>
      sql
        .unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
        .pipe(Effect.map((rows) => rows.map((row) => row.detail).join("\n")));
    assert.include(
      yield* plan(
        "SELECT * FROM orchestration_v2_coordination_assignments WHERE status IN ('queued', 'running')",
      ),
      "orchestration_v2_coordination_assignments_open",
    );
    assert.include(
      yield* plan(
        `SELECT assignment_id FROM orchestration_v2_coordination_assignments
         WHERE coordinator_thread_id = 'x' AND completed_at IS NOT NULL AND delivered_at IS NULL
           AND acknowledged_at IS NULL`,
      ),
      "orchestration_v2_coordination_assignments",
    );
    assert.include(
      yield* plan(
        `SELECT a.assignment_id FROM orchestration_v2_coordination_assignments a
         WHERE a.completed_at IS NOT NULL AND a.delivered_at IS NULL AND a.acknowledged_at IS NULL
         ORDER BY a.completed_at`,
      ),
      "orchestration_v2_coordination_assignments_owed",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "follows the engine's own events from startup, and recovers a run that ended before it",
  () =>
    Effect.gen(function* () {
      const s = yield* setup;
      const cancelQueued = (child: string, key: string) =>
        Effect.gen(function* () {
          const queued = yield* s.runFor(child, assignPrefix(key));
          yield* s.orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`cancel:${key}`),
            threadId: t(child),
            runId: queued!.id,
          });
        });
      yield* busy(s.orchestrator, "a");
      yield* busy(s.orchestrator, "b");
      yield* s.assign("before");
      yield* s.assign("after", "b");
      yield* cancelQueued("a", "before");
      yield* s.service.start();
      yield* cancelQueued("b", "after");
      // Immediate retries yield between attempts, so the stream's fibers run without any wall clock.
      const until = (key: string, status: string) =>
        Effect.flatMap(s.rowOf(key), (row) =>
          row?.status === status ? Effect.void : Effect.fail("not yet"),
        ).pipe(
          Effect.tapError(() => Effect.yieldNow),
          Effect.retry({ times: 5_000 }),
        );
      yield* until("before", "cancelled");
      yield* until("after", "cancelled");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
