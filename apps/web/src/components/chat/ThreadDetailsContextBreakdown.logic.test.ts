import { describe, expect, it } from "vite-plus/test";

import {
  contextBreakdownFromReport,
  contextBreakdownSegments,
  isContextBreakdownStale,
} from "./ThreadDetailsContextBreakdown.logic";

describe("contextBreakdownSegments", () => {
  it("gives each reported category its own color and its share of the window", () => {
    const segments = contextBreakdownSegments({
      capturedAt: "2026-12-14T12:00:00.000Z",
      totalTokens: 60_000,
      maxTokens: 200_000,
      categories: [
        { id: "system_prompt", kind: "used", label: "System prompt", tokens: 10_000 },
        { id: "messages", kind: "used", label: "Messages", tokens: 50_000 },
        { id: "something_new", kind: "used", label: "Something new", tokens: 2_000 },
        { id: "deferred_tools", kind: "deferred", label: "Deferred", tokens: 9_000 },
        { id: "free_space", kind: "free", label: "Free space", tokens: 138_000 },
        { id: "skills", kind: "used", label: "Skills", tokens: 0 },
      ],
    });
    expect(segments.map(({ key, colorClass, percent }) => [key, colorClass, percent])).toEqual([
      ["system_prompt", "bg-violet-500", 5],
      ["messages", "bg-sky-500", 25],
      ["something_new", "bg-indigo-500", 1],
      ["free_space", "bg-muted", 69],
    ]);
  });
});

describe("isContextBreakdownStale", () => {
  it("marks a breakdown older than the latest usage report", () => {
    const breakdown = { capturedAt: "2026-12-14T12:00:00.000Z" };
    expect(isContextBreakdownStale(breakdown, "2026-12-14T12:05:00.000Z")).toBe(true);
    expect(isContextBreakdownStale(breakdown, "2026-12-14T12:00:00.000Z")).toBe(false);
    expect(isContextBreakdownStale(breakdown, null)).toBe(false);
  });
});

describe("contextBreakdownFromReport", () => {
  it("keeps Claude's rows and shows a kind it does not know as unknown", () => {
    expect(
      contextBreakdownFromReport({
        source: "claude_estimate",
        capturedAt: "2026-12-15T12:00:00.000Z",
        model: "claude-opus-5-5",
        totalTokens: 10,
        maxTokens: 0,
        categories: [
          { id: "messages", kind: "used", name: "Messages", tokens: 8 },
          { id: null, kind: "future-kind", name: "Future", tokens: 2 },
        ],
        memoryFiles: [],
      }),
    ).toEqual({
      capturedAt: "2026-12-15T12:00:00.000Z",
      totalTokens: 10,
      maxTokens: null,
      categories: [
        { id: "messages", kind: "used", label: "Messages", tokens: 8 },
        { id: null, kind: "unknown", label: "Future", tokens: 2 },
      ],
    });
  });
});
