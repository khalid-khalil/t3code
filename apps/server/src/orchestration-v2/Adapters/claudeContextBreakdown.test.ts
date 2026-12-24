import {
  CONTEXT_BREAKDOWN_MAX_CATEGORIES,
  CONTEXT_BREAKDOWN_MAX_MEMORY_FILES,
} from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";

import { claudeContextBreakdown } from "./claudeContextBreakdown.ts";

const capturedAt = "2026-12-15T12:00:00.000Z";

it("keeps Claude Code's estimate as reported, classified by kind and labeled as an estimate", () => {
  const breakdown = claudeContextBreakdown(
    {
      model: "claude-opus-5-5",
      totalTokens: 61_000.4,
      maxTokens: 200_000,
      categories: [
        { id: "system_prompt", name: "System prompt", tokens: 9_000, kind: "used" },
        { id: "messages", name: "Messages", tokens: 52_000, kind: "used" },
        { id: "free_space", name: "Free space", tokens: 139_000, kind: "free" },
        // An older CLI sends neither id nor kind, only the deferred flag.
        { name: "Deferred tools", tokens: 3_000, isDeferred: true },
        { name: "Something new", tokens: -5 },
      ],
      memoryFiles: [{ path: "/repo/CLAUDE.md", tokens: 1_200 }],
    },
    capturedAt,
  );
  assert.deepEqual(breakdown, {
    source: "claude_estimate",
    capturedAt,
    model: "claude-opus-5-5",
    totalTokens: 61_000,
    maxTokens: 200_000,
    categories: [
      { id: "system_prompt", kind: "used", name: "System prompt", tokens: 9_000 },
      { id: "messages", kind: "used", name: "Messages", tokens: 52_000 },
      { id: "free_space", kind: "free", name: "Free space", tokens: 139_000 },
      { id: null, kind: "deferred", name: "Deferred tools", tokens: 3_000 },
      { id: null, kind: "unknown", name: "Something new", tokens: 0 },
    ],
    memoryFiles: [{ path: "/repo/CLAUDE.md", tokens: 1_200 }],
  });
});

it("caps categories and memory files", () => {
  const breakdown = claudeContextBreakdown(
    {
      model: "claude-opus-5-5",
      totalTokens: 1,
      maxTokens: 1,
      categories: Array.from({ length: CONTEXT_BREAKDOWN_MAX_CATEGORIES + 5 }, (_, index) => ({
        name: `Row ${index}`,
        tokens: 1,
        kind: "used",
      })),
      memoryFiles: Array.from({ length: CONTEXT_BREAKDOWN_MAX_MEMORY_FILES + 5 }, (_, index) => ({
        path: `/memory/${index}.md`,
        tokens: 1,
      })),
    },
    capturedAt,
  );
  assert.lengthOf(breakdown.categories, CONTEXT_BREAKDOWN_MAX_CATEGORIES);
  assert.lengthOf(breakdown.memoryFiles, CONTEXT_BREAKDOWN_MAX_MEMORY_FILES);
});
