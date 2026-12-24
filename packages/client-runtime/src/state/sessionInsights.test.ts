import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  derivePromptCacheStatus,
  deriveSessionContinuity,
  providerBillingBasis,
  sumSessionTokenUsage,
  sumSessionUsageByProvider,
} from "./sessionInsights.ts";

type Turn = Pick<
  OrchestrationV2ProviderTurn,
  "status" | "turnTokenUsage" | "model" | "promptDropped"
>;

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    status: "completed",
    model: "claude-opus-5-5",
    turnTokenUsage: {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 1_000,
      cachedInputTokens: 600,
      cacheCreationTokens: 100,
      outputTokens: 50,
    },
    ...overrides,
  };
}

describe("sumSessionTokenUsage", () => {
  it("splits input into uncached, cache read and cache write, per model", () => {
    const usage = sumSessionTokenUsage([
      turn(),
      turn({
        model: "gpt-5.5",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: true,
          inputTokens: 200,
          outputTokens: 20,
          reasoningTokens: 5,
          otherUsage: { inputTokens: 30, outputTokens: 3 },
        },
      }),
    ]);
    expect(usage.totals).toEqual({
      uncachedInputTokens: 500,
      cachedInputTokens: 600,
      cacheCreationTokens: 100,
      outputTokens: 70,
      reasoningTokens: 5,
    });
    expect(usage.byModel.map(({ model }) => model)).toEqual(["claude-opus-5-5", "gpt-5.5"]);
    expect(usage.otherTokens).toBe(33);
    expect(usage.countedTurns).toBe(2);
    expect(usage.incompleteTurns).toBe(0);
  });

  it("counts finished turns with partial or missing usage, and skips what was never billed", () => {
    const usage = sumSessionTokenUsage([
      turn({ turnTokenUsage: undefined }),
      turn({ status: "running", turnTokenUsage: undefined }),
      turn({ promptDropped: true }),
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          outputTokens: 10,
        },
      }),
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          localCommand: true,
          inputTokens: 0,
          outputTokens: 0,
        },
      }),
    ]);
    expect(usage.incompleteTurns).toBe(2);
    expect(usage.countedTurns).toBe(1);
    expect(usage.totals.outputTokens).toBe(10);
  });

  it("leaves a turn that ran several models unattributed", () => {
    const usage = sumSessionTokenUsage([
      turn({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          models: ["claude-opus-5-5", "claude-haiku-5-5"],
          inputTokens: 10,
          outputTokens: 1,
        },
      }),
    ]);
    expect(usage.byModel).toEqual([
      {
        model: null,
        totals: {
          uncachedInputTokens: 10,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 1,
          reasoningTokens: 0,
        },
      },
    ]);
  });
});

describe("derivePromptCacheStatus", () => {
  const now = Date.parse("2026-12-14T12:00:00.000Z");
  const base = {
    driver: "claudeAgent",
    continuity: "resumes",
    modelChanged: false,
    nowMs: now,
  } as const;

  it("estimates Claude's cache from the lifetime the last request wrote", () => {
    expect(
      derivePromptCacheStatus({
        ...base,
        usage: {
          inputTokens: 1_000,
          cachedInputTokens: 900,
          promptCacheTtlMs: 3_600_000,
          promptCacheExpiresAt: "2026-12-14T12:30:00.000Z",
        },
      }),
    ).toEqual({
      expiry: { kind: "likelyWarm", expiresAt: "2026-12-14T12:30:00.000Z", fullyWarmUntil: null },
      lastHitPercent: 90,
    });
    expect(
      derivePromptCacheStatus({
        ...base,
        usage: { inputTokens: 1_000, promptCacheExpiresAt: "2026-12-14T12:01:00.000Z" },
      })?.expiry,
    ).toEqual({ kind: "expiring", expiresAt: "2026-12-14T12:01:00.000Z" });
    expect(
      derivePromptCacheStatus({
        ...base,
        usage: { inputTokens: 1_000, promptCacheExpiresAt: "2026-12-14T11:00:00.000Z" },
      })?.expiry,
    ).toEqual({ kind: "likelyExpired", expiredAt: "2026-12-14T11:00:00.000Z" });
  });

  it("says when only part of a mixed 5-minute and 1-hour cache is still warm", () => {
    const usage = {
      inputTokens: 1_000,
      promptCacheTtlMs: 3_600_000,
      promptCacheShortestTtlMs: 300_000,
    };
    expect(
      derivePromptCacheStatus({
        ...base,
        usage: { ...usage, promptCacheExpiresAt: "2026-12-14T12:58:00.000Z" },
      })?.expiry,
    ).toEqual({
      kind: "likelyWarm",
      expiresAt: "2026-12-14T12:58:00.000Z",
      fullyWarmUntil: "2026-12-14T12:03:00.000Z",
    });
    expect(
      derivePromptCacheStatus({
        ...base,
        usage: { ...usage, promptCacheExpiresAt: "2026-12-14T12:40:00.000Z" },
      })?.expiry,
    ).toEqual({ kind: "partlyWarm", expiresAt: "2026-12-14T12:40:00.000Z" });
  });

  it("does not guess an expiry when none was reported or the cache will not be used", () => {
    const usage = { inputTokens: 1_000, cachedInputTokens: 1_000 };
    expect(derivePromptCacheStatus({ ...base, usage })).toEqual({
      expiry: { kind: "unknown" },
      lastHitPercent: 100,
    });
    expect(
      derivePromptCacheStatus({
        ...base,
        driver: "codex",
        usage: { inputTokens: 400, cachedInputTokens: 100 },
      }),
    ).toEqual({ expiry: { kind: "notReported" }, lastHitPercent: 25 });
    expect(derivePromptCacheStatus({ ...base, continuity: "handoff", usage })?.expiry).toEqual({
      kind: "notUsed",
    });
    expect(derivePromptCacheStatus({ ...base, modelChanged: true, usage })?.expiry).toEqual({
      kind: "modelChanged",
    });
    expect(derivePromptCacheStatus({ ...base, usage: null })).toBeNull();
  });
});

describe("deriveSessionContinuity", () => {
  const ref = { nativeId: "session-1" } as never;
  const base = {
    handoffPending: false,
    freshSessionPending: false,
    providerUsable: true,
    lastSessionError: null,
  };

  it("follows the next message's destination before the provider session's state", () => {
    const providerThread = { status: "idle", nativeThreadRef: ref } as const;
    expect(deriveSessionContinuity({ ...base, providerThread, freshSessionPending: true })).toBe(
      "freshSession",
    );
    expect(deriveSessionContinuity({ ...base, providerThread, handoffPending: true })).toBe(
      "handoff",
    );
    expect(deriveSessionContinuity({ ...base, providerThread })).toBe("resumes");
  });

  it("names sessions that cannot or may not resume", () => {
    const idle = { status: "idle", nativeThreadRef: ref } as const;
    expect(deriveSessionContinuity({ ...base, providerThread: null })).toBe("noNativeSession");
    expect(
      deriveSessionContinuity({
        ...base,
        providerThread: { status: "idle", nativeThreadRef: null },
      }),
    ).toBe("noNativeSession");
    expect(
      deriveSessionContinuity({
        ...base,
        providerThread: { status: "closed", nativeThreadRef: ref },
      }),
    ).toBe("ended");
    expect(deriveSessionContinuity({ ...base, providerThread: idle, providerUsable: false })).toBe(
      "providerUnavailable",
    );
    expect(
      deriveSessionContinuity({
        ...base,
        providerThread: { status: "error", nativeThreadRef: ref },
      }),
    ).toBe("uncertain");
    expect(
      deriveSessionContinuity({ ...base, providerThread: idle, lastSessionError: "spawn failed" }),
    ).toBe("uncertain");
  });
});

describe("sumSessionUsageByProvider", () => {
  it("keeps each provider instance's usage apart", () => {
    const providerThreads = [
      { id: "p1", providerInstanceId: "claudeAgent", driver: "claudeAgent" },
      { id: "p2", providerInstanceId: "codex", driver: "codex" },
      { id: "p3", providerInstanceId: "claudeAgent", driver: "claudeAgent" },
    ] as never;
    const groups = sumSessionUsageByProvider(
      [
        { ...turn(), providerThreadId: "p1" },
        { ...turn({ model: "gpt-5.5" }), providerThreadId: "p2" },
        { ...turn(), providerThreadId: "p3" },
        { ...turn({ model: null as never }), providerThreadId: "missing" },
      ] as never,
      providerThreads,
    );
    expect(
      groups.map(({ providerInstanceId, driver, usage }) => [
        providerInstanceId,
        driver,
        usage.countedTurns,
      ]),
    ).toEqual([
      ["claudeAgent", "claudeAgent", 2],
      ["codex", "codex", 1],
      [null, null, 1],
    ]);
  });
});

describe("providerBillingBasis", () => {
  const provider = (driver: string, auth: ServerProvider["auth"]) =>
    ({ driver, auth }) as unknown as Pick<ServerProvider, "driver" | "auth">;

  it("tells API keys from subscriptions and stays unknown otherwise", () => {
    expect(
      providerBillingBasis(provider("claudeAgent", { status: "authenticated", type: "apiKey" })),
    ).toBe("apiKey");
    expect(
      providerBillingBasis(provider("claudeAgent", { status: "authenticated", type: "max" })),
    ).toBe("subscription");
    expect(
      providerBillingBasis(provider("codex", { status: "authenticated", type: "chatgpt" })),
    ).toBe("subscription");
    expect(
      providerBillingBasis(
        provider("claudeAgent", {
          status: "authenticated",
          type: "max",
          endpoint: "https://proxy.example",
        }),
      ),
    ).toBe("unknown");
    expect(providerBillingBasis(provider("codex", { status: "unknown" }))).toBe("unknown");
    expect(providerBillingBasis(null)).toBe("unknown");
  });
});
