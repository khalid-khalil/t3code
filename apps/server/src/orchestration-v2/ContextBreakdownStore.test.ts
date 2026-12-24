import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ContextBreakdown } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as ContextBreakdownStore from "./ContextBreakdownStore.ts";

const breakdown: OrchestrationV2ContextBreakdown = {
  source: "claude_estimate",
  capturedAt: "2026-12-16T17:27:00.000Z",
  model: "claude-opus-5-5",
  totalTokens: 82_000,
  maxTokens: 1_000_000,
  categories: [{ id: null, kind: "messages", name: "Messages", tokens: 42_000 }],
  memoryFiles: [],
};

const layer = Layer.effect(
  ContextBreakdownStore.ContextBreakdownStore,
  ContextBreakdownStore.make,
).pipe(Layer.provideMerge(KeyValueStore.layerMemory));

describe("ContextBreakdownStore", () => {
  it.effect("keeps the last breakdown per thread and reads garbage as none", () =>
    Effect.gen(function* () {
      const store = yield* ContextBreakdownStore.ContextBreakdownStore;
      const thread = ThreadId.make("thread-1");
      expect(yield* store.get(thread)).toBeNull();
      yield* store.set(thread, breakdown);
      expect(yield* store.get(thread)).toEqual(breakdown);
      yield* (yield* KeyValueStore.KeyValueStore).set("thread-2", "not json");
      expect(yield* store.get(ThreadId.make("thread-2"))).toBeNull();
    }).pipe(Effect.provide(layer)),
  );
});
