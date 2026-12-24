import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ContextBreakdown } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as ServerConfig from "../config.ts";

/**
 * The last context breakdown each thread reported. Claude only estimates while its process runs,
 * so this keeps the latest estimate readable after a restart or while the session is idle.
 * A cache: losing it only means showing nothing until the next reply.
 */
export class ContextBreakdownStore extends Context.Service<
  ContextBreakdownStore,
  {
    readonly get: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ContextBreakdown | null>;
    readonly set: (
      threadId: ThreadId,
      breakdown: OrchestrationV2ContextBreakdown,
    ) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ContextBreakdownStore") {}

const codec = Schema.fromJsonString(OrchestrationV2ContextBreakdown);

export const make = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore;
  const get = Effect.fn("ContextBreakdownStore.get")(function* (threadId: ThreadId) {
    const raw = yield* store.get(threadId).pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) return null;
    return yield* Schema.decodeEffect(codec)(raw).pipe(Effect.orElseSucceed(() => null));
  });
  const set = Effect.fn("ContextBreakdownStore.set")(function* (
    threadId: ThreadId,
    breakdown: OrchestrationV2ContextBreakdown,
  ) {
    yield* Schema.encodeEffect(codec)(breakdown).pipe(
      Effect.flatMap((raw) => store.set(threadId, raw)),
      Effect.catch((cause) => Effect.logWarning("Failed to save context breakdown", { cause })),
    );
  });
  return ContextBreakdownStore.of({ get, set });
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return Layer.effect(ContextBreakdownStore, make).pipe(
      Layer.provide(
        KeyValueStore.layerFileSystem(path.join(config.stateDir, "context-breakdowns")).pipe(
          Layer.catch(() => KeyValueStore.layerMemory),
        ),
      ),
    );
  }),
);
