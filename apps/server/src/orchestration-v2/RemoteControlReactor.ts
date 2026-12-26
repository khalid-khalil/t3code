import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isPermanentRemoteControlFailure,
  type OrchestrationV2DomainEvent,
  threadWantsRemoteControl,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

type Trigger = "thread" | "session";

// A run brings the native conversation Remote Control needs, and a closed session takes it away.
function remoteControlTrigger(event: OrchestrationV2DomainEvent): Trigger | null {
  switch (event.type) {
    case "thread.created":
    case "thread.metadata-updated":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.runtime-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return "thread";
    case "run.updated":
      return event.payload.status === "running" || event.payload.completedAt !== null
        ? "session"
        : null;
    case "provider-session.detached":
      return "session";
    case "provider-session.updated":
      // `connecting` also means the process is gone and wants the thread's current conversation.
      return event.payload.status === "stopped" ||
        event.payload.status === "error" ||
        event.payload.remoteControl?.state === "connecting"
        ? "session"
        : null;
    default:
      return null;
  }
}

/** Keeps every thread that wants Remote Control connected, with or without a turn. */
const makeReconcile = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const policies = yield* RuntimePolicy.RuntimePolicyV2;

  return Effect.fn("RemoteControlReactor.reconcile")(function* (
    threadId: ThreadId,
    trigger: Trigger,
  ) {
    const row = yield* projections.findThread(threadId);
    if (row === null) return;
    const { thread, providerThreads, providerSessions } =
      yield* projections.getThreadProviderContext(threadId, row.providerInstanceId);
    const providerThread = providerThreads.find(
      (entry) => entry.id === thread.activeProviderThreadId,
    );
    if (providerThread === undefined || providerThread.providerSessionId === null) return;
    const { providerSessionId } = providerThread;
    const live = Option.getOrUndefined(
      yield* sessions.get(providerSessionId, { touchActivity: false }),
    );
    if (!threadWantsRemoteControl(thread)) {
      if (live?.providerSession.remoteControl !== undefined) {
        yield* live.setRemoteControl?.({ enabled: false }) ?? Effect.void;
      }
      return;
    }
    const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
    const { modelSelection } = thread;
    if (
      nativeThreadId == null ||
      providerThread.status === "error" ||
      providerThread.providerInstanceId !== modelSelection.instanceId
    ) {
      return;
    }
    const recorded = providerSessions.find((session) => session.id === providerSessionId);
    if (
      trigger === "session" &&
      live === undefined &&
      isPermanentRemoteControlFailure(recorded?.remoteControl)
    ) {
      return;
    }
    const adapter = yield* adapters.get(modelSelection.instanceId);
    if ((yield* adapter.getCapabilities()).sessions.supportsRemoteControl !== true) return;
    const runtimePolicy = yield* policies.resolve({ thread, modelSelection });
    const session =
      live ??
      (yield* sessions.open({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
        expectedDriver: providerThread.nativeThreadRef?.driver ?? providerThread.driver,
        ...(recorded === undefined ? {} : { resumeFromSession: recorded }),
        initialNativeThreadId: nativeThreadId,
      }));
    const loaded =
      live === undefined
        ? yield* session.resumeThread({ providerThread, threadId, modelSelection, runtimePolicy })
        : providerThread;
    yield* (
      session.setRemoteControl?.({
        enabled: true,
        appThread: thread,
        providerThread: loaded,
        modelSelection,
        runtimePolicy,
      }) ?? Effect.void
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const environment = yield* HostProcess.Environment;
    // A dev server often runs on a copy of real threads, whose sessions belong to the real one.
    if (config.devUrl !== undefined && environment.T3CODE_REMOTE_CONTROL_IN_DEV !== "1") return;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reconcile = yield* makeReconcile;
    const threads = yield* KeyedLock.makeRunner<ThreadId>();
    // Threads that wanted it, so one that stops wanting it is still visited to disconnect.
    const wanted = new Set<ThreadId>();

    const visit = (threadId: ThreadId, trigger: Trigger) =>
      threads.run(
        threadId,
        reconcile(threadId, trigger).pipe(
          Effect.timeout("2 minutes"),
          Effect.catchCause((cause) =>
            Effect.logWarning("Remote Control could not follow its thread", { threadId, cause }),
          ),
        ),
      );

    const events = orchestrator.streamReactorEvents("lifecycle");
    yield* forkParked(
      Stream.runForEach(
        events,
        // Per-event filter; reconcile owns the span.
        Effect.fnUntraced(function* (event) {
          const trigger = remoteControlTrigger(event);
          if (trigger === null) return;
          const thread = yield* projections.findThread(event.threadId).pipe(Effect.option);
          // Unread, the thread keeps its place, and the next round looks again.
          if (Option.isNone(thread)) return;
          if (thread.value !== null && threadWantsRemoteControl(thread.value)) {
            wanted.add(event.threadId);
          } else if (!wanted.delete(event.threadId)) {
            return;
          }
          yield* visit(event.threadId, trigger);
        }),
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getShellSnapshot();
        for (const thread of snapshot.threads) {
          if (threadWantsRemoteControl(thread)) wanted.add(thread.id);
        }
        yield* Effect.forEach(wanted, (threadId) => visit(threadId, "thread"), { discard: true });
        // A session that failed to open leaves no event to retry on.
        yield* Effect.suspend(() =>
          Effect.forEach(wanted, (threadId) => visit(threadId, "session"), { discard: true }),
        ).pipe(Effect.delay("5 minutes"), Effect.repeat(Schedule.forever));
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Remote Control could not read its threads", { cause }),
        ),
      ),
    );
  }),
);
