import type { EnvironmentId, ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";

import { useLocalStorage } from "../../hooks/useLocalStorage";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { providerClients } from "../settings/providerDriverMeta";
import {
  contextBreakdownFromReport,
  contextBreakdownSegments,
  isContextBreakdownStale,
  type ContextBreakdown,
} from "./ThreadDetailsContextBreakdown.logic";
import { ThreadDetailsContext, UsageRow } from "./ThreadDetailsUsage";

/** Claude's estimate of what fills the context, fetched only while shown. */
function useContextBreakdown(source: ContextBreakdownSource | null, enabled: boolean) {
  const query = useEnvironmentQuery(
    enabled && source !== null
      ? orchestrationEnvironment.contextBreakdown({
          environmentId: source.environmentId,
          input: { threadId: source.threadId },
        })
      : null,
  );
  const report = query.data;
  const latestUsageAt = source?.latestUsageAt ?? null;
  const { dataUpdatedAt, isPending, refresh } = query;
  const shown = report !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the estimate lives in Claude's process; ask again when newer usage arrives (at most every 15s once one is shown)
  useEffect(() => {
    if (!enabled || latestUsageAt === null || isPending) return;
    const newerBy = Date.parse(latestUsageAt) - dataUpdatedAt;
    if (newerBy <= 0 || (shown && newerBy < 15_000)) return;
    refresh();
  }, [enabled, latestUsageAt, dataUpdatedAt, isPending, shown, refresh]);
  return report ? contextBreakdownFromReport(report) : null;
}

export interface ContextBreakdownSource {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind | null;
  readonly latestUsageAt: string | null;
}

/** The context row; with Claude, clicking it shows or hides what fills the context. */
export function ThreadDetailsContextWithBreakdown({
  usage,
  source,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly source: ContextBreakdownSource | null;
}) {
  const [open, setOpen] = useLocalStorage(
    "t3code:thread-details:context-breakdown-open",
    false,
    Schema.Boolean,
  );
  const canBreakDown = source?.driver === "claudeAgent";
  const breakdown = useContextBreakdown(source, canBreakDown && open);
  if (!canBreakDown || source === null) return <ThreadDetailsContext usage={usage} />;
  return (
    <ThreadDetailsContext
      usage={usage}
      breakdown={{
        open,
        onToggle: () => setOpen(!open),
        content: (
          <ThreadDetailsContextBreakdown
            driver={source.driver}
            breakdown={breakdown}
            latestUsageAt={source.latestUsageAt}
          />
        ),
      }}
    />
  );
}

export function ThreadDetailsContextBreakdown({
  driver,
  breakdown,
  latestUsageAt = null,
}: {
  readonly driver: ProviderDriverKind | null;
  /** Null until a provider-reported breakdown can be read; see ContextBreakdown. */
  readonly breakdown: ContextBreakdown | null;
  readonly latestUsageAt?: string | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  if (driver === null) return null;
  const label = gt({
    context: "thread details row label: what fills the context window",
  })`Breakdown`;

  if (breakdown === null) {
    const provider = providerClients.get(driver)?.label ?? driver;
    const detail =
      driver === "claudeAgent"
        ? gt`Claude has not reported what fills this session's context yet. It answers while its session is open.`
        : gt`${{ provider }} does not report what fills its context.`;
    const value = driver === "claudeAgent" ? gt`Unavailable` : gt`Not reported`;
    return (
      <UsageRow
        label={label}
        fill={null}
        tone={null}
        value={value}
        description={[detail]}
        tooltip={<span className="text-foreground">{detail}</span>}
      />
    );
  }

  const segments = contextBreakdownSegments(breakdown);
  const stale = isContextBreakdownStale(breakdown, latestUsageAt);
  const capturedAt = new Date(breakdown.capturedAt).toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const percent = (value: number) => `${value < 1 && value > 0 ? "<1" : Math.round(value)}%`;
  return (
    <div className="col-span-3 grid gap-1.5 px-2.5 py-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        <span className="text-end text-muted-foreground tabular-nums">
          {stale
            ? gt`Outdated estimate from ${{ time: capturedAt }}`
            : gt`Estimated by Claude Code at ${{ time: capturedAt }}`}
        </span>
      </div>
      <div
        className="flex h-2 overflow-hidden rounded-full bg-muted forced-colors:outline"
        role="img"
        aria-label={gt`Context breakdown estimated by Claude Code`}
      >
        {segments.map((segment) => (
          <span
            key={segment.key}
            className={cn("h-full", segment.colorClass)}
            style={{ width: `${Math.min(100, segment.percent)}%` }}
          />
        ))}
      </div>
      <ul className="grid gap-0.5">
        {segments.map((segment) => (
          <li key={segment.key} className="flex items-center gap-2">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", segment.colorClass)} />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{segment.label}</span>
            <span className="text-foreground/80 tabular-nums">
              {formatContextWindowTokens(segment.tokens, locale)}
            </span>
            <span className="w-9 text-end text-muted-foreground tabular-nums">
              {percent(segment.percent)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
