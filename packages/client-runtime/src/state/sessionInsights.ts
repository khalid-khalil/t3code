import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";

export interface SessionTokenTotals {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export interface SessionModelUsage {
  /** Null when the provider did not name one model for the turn, so it cannot be priced. */
  readonly model: string | null;
  readonly totals: SessionTokenTotals;
}

export interface SessionTokenUsage {
  readonly totals: SessionTokenTotals;
  readonly byModel: ReadonlyArray<SessionModelUsage>;
  /** Native subagent and compaction tokens the provider reported without a model. */
  readonly otherTokens: number;
  readonly countedTurns: number;
  /** Finished turns whose usage the provider reported only in part, or not at all. */
  readonly incompleteTurns: number;
}

const EMPTY_TOTALS: SessionTokenTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

const FINISHED_TURN_STATUSES = new Set(["completed", "interrupted", "failed", "cancelled"]);

function addTotals(left: SessionTokenTotals, right: SessionTokenTotals): SessionTokenTotals {
  return {
    uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheCreationTokens: left.cacheCreationTokens + right.cacheCreationTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  };
}

export function sessionTotalTokens(totals: SessionTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

/**
 * Billed tokens summed over a thread's provider turns. Pass every turn, rewound ones included:
 * their requests were billed even though the conversation dropped them.
 */
export function sumSessionTokenUsage(
  turns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "status" | "turnTokenUsage" | "model" | "promptDropped">
  >,
): SessionTokenUsage {
  let totals = EMPTY_TOTALS;
  const byModel = new Map<string | null, SessionTokenTotals>();
  let otherTokens = 0;
  let countedTurns = 0;
  let incompleteTurns = 0;
  for (const turn of turns) {
    if (turn.promptDropped === true) continue;
    const usage = turn.turnTokenUsage;
    if (usage === undefined) {
      if (FINISHED_TURN_STATUSES.has(turn.status)) incompleteTurns += 1;
      continue;
    }
    // A local command's counters describe its result, not model work.
    if (usage.localCommand === true) continue;
    if (usage.usageStatus !== "complete" && FINISHED_TURN_STATUSES.has(turn.status)) {
      incompleteTurns += 1;
    }
    const cached = usage.cachedInputTokens ?? 0;
    const created = usage.cacheCreationTokens ?? 0;
    // Input includes cache reads and writes.
    const turnTotals: SessionTokenTotals = {
      uncachedInputTokens: Math.max(0, (usage.inputTokens ?? 0) - cached - created),
      cachedInputTokens: cached,
      cacheCreationTokens: created,
      outputTokens: usage.outputTokens ?? 0,
      reasoningTokens: usage.reasoningTokens ?? 0,
    };
    if (sessionTotalTokens(turnTotals) === 0 && usage.otherUsage === undefined) continue;
    countedTurns += 1;
    totals = addTotals(totals, turnTotals);
    const models = usage.models ?? [];
    const model =
      models.length === 1 ? models[0]! : models.length > 1 ? null : (turn.model ?? null);
    byModel.set(model, addTotals(byModel.get(model) ?? EMPTY_TOTALS, turnTotals));
    if (usage.otherUsage !== undefined) {
      otherTokens += usage.otherUsage.inputTokens + usage.otherUsage.outputTokens;
    }
  }
  return {
    totals,
    byModel: [...byModel].map(([model, modelTotals]) => ({ model, totals: modelTotals })),
    otherTokens,
    countedTurns,
    incompleteTurns,
  };
}

// T3 times the cache from when the response starts arriving, which is after the request started,
// so an expiry this close is treated as already passing.
const PROMPT_CACHE_EXPIRY_MARGIN_MS = 2 * 60_000;

export type PromptCacheExpiry =
  /** Derived from the lifetime the last request's cache writes reported; never checked with the provider. */
  | {
      readonly kind: "likelyWarm";
      readonly expiresAt: string;
      /** When the shorter-lived part of the prompt (tool definitions) stops being cached. */
      readonly fullyWarmUntil: string | null;
    }
  /** The shorter-lived part has expired; the rest may still be cached until `expiresAt`. */
  | { readonly kind: "partlyWarm"; readonly expiresAt: string }
  | { readonly kind: "expiring"; readonly expiresAt: string }
  | { readonly kind: "likelyExpired"; readonly expiredAt: string }
  /** The provider reports lifetimes, but the last request wrote no cache entry, so none is known. */
  | { readonly kind: "unknown" }
  /** The provider never reports how long it keeps a cache. */
  | { readonly kind: "notReported" }
  /** The next message goes to another provider session, which starts without this cache. */
  | { readonly kind: "notUsed" }
  /** The next message uses another model, which cannot read this model's cache. */
  | { readonly kind: "modelChanged" };

export interface PromptCacheStatus {
  readonly expiry: PromptCacheExpiry;
  /** Share of the last request's input read from cache, as the provider reported it. */
  readonly lastHitPercent: number | null;
}

export function derivePromptCacheStatus(input: {
  readonly driver: string | null | undefined;
  readonly usage: Pick<
    OrchestrationV2ProviderTurnTokenUsage,
    | "inputTokens"
    | "cachedInputTokens"
    | "promptCacheExpiresAt"
    | "promptCacheTtlMs"
    | "promptCacheShortestTtlMs"
  > | null;
  readonly continuity: SessionContinuity;
  readonly modelChanged: boolean;
  readonly nowMs: number;
}): PromptCacheStatus | null {
  const { usage, nowMs } = input;
  if (usage === null) return null;
  const lastHitPercent =
    usage.inputTokens !== undefined &&
    usage.inputTokens > 0 &&
    usage.cachedInputTokens !== undefined
      ? Math.round((Math.min(usage.cachedInputTokens, usage.inputTokens) / usage.inputTokens) * 100)
      : null;
  const status = (expiry: PromptCacheExpiry): PromptCacheStatus => ({ expiry, lastHitPercent });
  if (input.continuity !== "resumes" && input.continuity !== "uncertain") {
    return status({ kind: "notUsed" });
  }
  if (input.modelChanged) return status({ kind: "modelChanged" });
  if (input.driver !== "claudeAgent") return status({ kind: "notReported" });
  const expiresAt = usage.promptCacheExpiresAt;
  const expiresAtMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (expiresAt === undefined || !Number.isFinite(expiresAtMs)) return status({ kind: "unknown" });
  if (nowMs >= expiresAtMs) return status({ kind: "likelyExpired", expiredAt: expiresAt });
  if (nowMs >= expiresAtMs - PROMPT_CACHE_EXPIRY_MARGIN_MS) {
    return status({ kind: "expiring", expiresAt });
  }
  const shortestTtlMs = usage.promptCacheShortestTtlMs;
  const ttlMs = usage.promptCacheTtlMs;
  if (shortestTtlMs === undefined || ttlMs === undefined || shortestTtlMs >= ttlMs) {
    return status({ kind: "likelyWarm", expiresAt, fullyWarmUntil: null });
  }
  const fullyWarmUntilMs = expiresAtMs - (ttlMs - shortestTtlMs);
  return nowMs >= fullyWarmUntilMs - PROMPT_CACHE_EXPIRY_MARGIN_MS
    ? status({ kind: "partlyWarm", expiresAt })
    : status({
        kind: "likelyWarm",
        expiresAt,
        fullyWarmUntil: DateTime.formatIso(DateTime.makeUnsafe(fullyWarmUntilMs)),
      });
}

export type SessionContinuity =
  /** `/clear` armed a fresh session for the next message. */
  | "freshSession"
  /** The next message goes to another provider session with a summary of this one. */
  | "handoff"
  /** The session's provider is disabled or unavailable, so nothing can resume it now. */
  | "providerUnavailable"
  | "noNativeSession"
  | "ended"
  /** The provider session reported an error; whether it resumes is decided when the next turn starts. */
  | "uncertain"
  /** T3's records point at a resumable session; the provider's own files were not checked. */
  | "resumes";

export function deriveSessionContinuity(input: {
  readonly providerThread:
    | Pick<OrchestrationV2ProviderThread, "status" | "nativeThreadRef">
    | null
    | undefined;
  readonly handoffPending: boolean;
  readonly freshSessionPending: boolean;
  readonly providerUsable: boolean;
  readonly lastSessionError: string | null;
}): SessionContinuity {
  if (input.freshSessionPending) return "freshSession";
  if (input.handoffPending) return "handoff";
  const thread = input.providerThread;
  if (thread == null || thread.nativeThreadRef === null) return "noNativeSession";
  if (thread.status === "closed" || thread.status === "archived") return "ended";
  if (!input.providerUsable) return "providerUnavailable";
  if (thread.status === "error" || input.lastSessionError !== null) return "uncertain";
  return "resumes";
}

export interface ProviderSessionUsage {
  readonly providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | null;
  readonly driver: OrchestrationV2ProviderThread["driver"] | null;
  readonly usage: SessionTokenUsage;
}

/**
 * Splits a thread's usage by the provider instance that ran each turn, so a subscription's usage
 * and an API key's spend are never added together.
 */
export function sumSessionUsageByProvider(
  turns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      "status" | "turnTokenUsage" | "model" | "promptDropped" | "providerThreadId"
    >
  >,
  providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "providerInstanceId" | "driver">
  >,
): ReadonlyArray<ProviderSessionUsage> {
  const owners = new Map(providerThreads.map((thread) => [thread.id, thread]));
  const groups = new Map<
    ProviderSessionUsage["providerInstanceId"],
    { driver: ProviderSessionUsage["driver"]; turns: Array<(typeof turns)[number]> }
  >();
  for (const turn of turns) {
    const owner = owners.get(turn.providerThreadId);
    const key = owner?.providerInstanceId ?? null;
    const group = groups.get(key) ?? { driver: owner?.driver ?? null, turns: [] };
    group.turns.push(turn);
    groups.set(key, group);
  }
  return [...groups].map(([providerInstanceId, group]) => ({
    providerInstanceId,
    driver: group.driver,
    usage: sumSessionTokenUsage(group.turns),
  }));
}

export type ProviderBillingBasis = "apiKey" | "subscription" | "unknown";

/** How the session's provider login pays for requests, as far as its auth status tells. */
export function providerBillingBasis(
  provider: Pick<ServerProvider, "driver" | "auth"> | null | undefined,
): ProviderBillingBasis {
  const auth = provider?.auth;
  // A custom endpoint bills by its own terms, whatever login the CLI reports.
  if (auth === undefined || auth.status !== "authenticated" || auth.endpoint !== undefined) {
    return "unknown";
  }
  if (auth.type === "apiKey") return "apiKey";
  if (provider?.driver === "codex") return auth.type === "chatgpt" ? "subscription" : "unknown";
  // Claude reports the subscription tier, such as max or pro, as its auth type.
  if (provider?.driver === "claudeAgent" && auth.type !== undefined) return "subscription";
  return "unknown";
}
