import type { OrchestrationV2ContextBreakdown } from "@t3tools/contracts";

/**
 * T3's shape for a provider-reported context breakdown. Claude fills it from Claude Code's
 * `summary` context usage, which is its own local estimate, so the panel labels it as one.
 */
export interface ContextBreakdown {
  readonly capturedAt: string;
  readonly totalTokens: number;
  readonly maxTokens: number | null;
  readonly categories: ReadonlyArray<{
    /** The provider's stable category id, when it sends one. */
    readonly id: string | null;
    readonly kind: "used" | "free" | "buffer" | "deferred" | "unknown";
    /** Provider-authored text; stays in English. */
    readonly label: string;
    readonly tokens: number;
  }>;
}

// Solid, distinct colors that hold up on both themes. Free space stays neutral.
const CATEGORY_COLORS: Readonly<Record<string, string>> = {
  messages: "bg-sky-500",
  system_prompt: "bg-violet-500",
  system_tools: "bg-amber-500",
  mcp_tools: "bg-orange-500",
  mcp_instructions: "bg-lime-500",
  skills: "bg-emerald-500",
  memory_files: "bg-pink-500",
  custom_agents: "bg-cyan-500",
  autocompact_buffer: "bg-zinc-500",
};
const FALLBACK_COLORS = [
  "bg-indigo-500",
  "bg-rose-500",
  "bg-teal-500",
  "bg-fuchsia-500",
  "bg-yellow-500",
];
const FREE_COLOR = "bg-muted";

export interface ContextBreakdownSegment {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  /** Share of the context window, or of the reported total when the window is unknown. */
  readonly percent: number;
  readonly colorClass: string;
  readonly kind: ContextBreakdown["categories"][number]["kind"];
}

export function contextBreakdownSegments(
  breakdown: ContextBreakdown,
): ReadonlyArray<ContextBreakdownSegment> {
  const denominator =
    breakdown.maxTokens !== null && breakdown.maxTokens > 0
      ? breakdown.maxTokens
      : breakdown.categories.reduce((sum, category) => sum + Math.max(0, category.tokens), 0);
  let fallback = 0;
  return breakdown.categories
    .filter((category) => category.tokens > 0 && category.kind !== "deferred")
    .map((category, index) => {
      const known = category.id === null ? undefined : CATEGORY_COLORS[category.id];
      const colorClass =
        category.kind === "free"
          ? FREE_COLOR
          : (known ?? FALLBACK_COLORS[fallback++ % FALLBACK_COLORS.length]!);
      return {
        key: category.id ?? `${category.label}:${index}`,
        label: category.label,
        tokens: category.tokens,
        percent: denominator > 0 ? (category.tokens / denominator) * 100 : 0,
        colorClass,
        kind: category.kind,
      };
    });
}

const KINDS = new Set(["used", "free", "buffer", "deferred"]);

export function contextBreakdownFromReport(
  report: OrchestrationV2ContextBreakdown,
): ContextBreakdown {
  return {
    capturedAt: report.capturedAt,
    totalTokens: report.totalTokens,
    maxTokens: report.maxTokens > 0 ? report.maxTokens : null,
    categories: report.categories.map((category) => ({
      id: category.id,
      // A kind a newer CLI adds is shown without a guess at what it is.
      kind: KINDS.has(category.kind)
        ? (category.kind as ContextBreakdown["categories"][number]["kind"])
        : "unknown",
      label: category.name,
      tokens: category.tokens,
    })),
  };
}

/** A breakdown captured before the latest reported usage describes an earlier context. */
export function isContextBreakdownStale(
  breakdown: Pick<ContextBreakdown, "capturedAt">,
  latestUsageAt: string | null,
): boolean {
  if (latestUsageAt === null) return false;
  const captured = Date.parse(breakdown.capturedAt);
  const latest = Date.parse(latestUsageAt);
  return Number.isFinite(captured) && Number.isFinite(latest) && captured < latest;
}
