import {
  CONTEXT_BREAKDOWN_MAX_CATEGORIES,
  CONTEXT_BREAKDOWN_MAX_MEMORY_FILES,
  type OrchestrationV2ContextBreakdown,
} from "@t3tools/contracts/orchestrationV2";

/**
 * The part of Claude Code's `getContextUsage` answer T3 keeps. Read only with
 * `detail: "summary"`: the default, "full", counts every category with the token-count API, which
 * is a network call. Summary counts are Claude Code's own local estimates, so T3 labels them so.
 */
export interface ClaudeContextUsageSummary {
  readonly categories: ReadonlyArray<{
    readonly id?: string | undefined;
    readonly name: string;
    readonly tokens: number;
    readonly kind?: string | undefined;
    readonly isDeferred?: boolean | undefined;
  }>;
  readonly totalTokens: number;
  readonly maxTokens: number;
  readonly model: string;
  readonly memoryFiles?: ReadonlyArray<{ readonly path: string; readonly tokens: number }>;
}

const count = (value: number) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

/** Keeps what the panel shows, capped, and never invents a row Claude Code did not report. */
export function claudeContextBreakdown(
  usage: ClaudeContextUsageSummary,
  capturedAt: string,
): OrchestrationV2ContextBreakdown {
  return {
    source: "claude_estimate",
    capturedAt,
    model: usage.model,
    totalTokens: count(usage.totalTokens),
    maxTokens: count(usage.maxTokens),
    categories: usage.categories.slice(0, CONTEXT_BREAKDOWN_MAX_CATEGORIES).map((category) => ({
      id: category.id ?? null,
      // Older CLIs only mark deferred rows; classify on kind, never on the English name.
      kind: category.kind ?? (category.isDeferred ? "deferred" : "unknown"),
      name: category.name,
      tokens: count(category.tokens),
    })),
    memoryFiles: (usage.memoryFiles ?? [])
      .slice(0, CONTEXT_BREAKDOWN_MAX_MEMORY_FILES)
      .map((file) => ({ path: file.path, tokens: count(file.tokens) })),
  };
}
