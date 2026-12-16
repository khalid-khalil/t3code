import type {
  ThreadId,
  EnvironmentId,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
  ServerProvider,
  UsageCostEstimate,
} from "@t3tools/contracts";
import {
  derivePromptCacheStatus,
  providerBillingBasis,
  sessionTotalTokens,
  sumSessionUsageByProvider,
  type ProviderSessionUsage,
  type SessionContinuity,
} from "@t3tools/client-runtime/state/session-insights";
import { part, plural, useGT } from "gt-react";
import { useEffect } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { useEnvironmentQuery } from "../../state/query";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { providerClients } from "../settings/providerDriverMeta";
import { ThreadDetailsContextBreakdown } from "./ThreadDetailsContextBreakdown";
import { contextBreakdownFromReport } from "./ThreadDetailsContextBreakdown.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

export interface ThreadDetailsSessionInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The provider session that holds the thread's conversation now, not the composer's pick. */
  readonly activeProviderThread: Pick<
    OrchestrationV2ProviderThread,
    "id" | "driver" | "providerInstanceId"
  > | null;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "id" | "providerInstanceId" | "driver">
  >;
  /** Every provider turn of the thread, across provider switches and rewinds. */
  readonly providerTurns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      "status" | "turnTokenUsage" | "model" | "promptDropped" | "providerThreadId"
    >
  >;
  readonly liveUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly continuity: SessionContinuity;
  readonly modelChanged: boolean;
  readonly backgroundTasks: number;
}

// The estimate request carries at most this many model records.
const MAX_ESTIMATE_RECORDS = 64;

function TooltipLines({ lines }: { readonly lines: ReadonlyArray<string | null> }) {
  const [first, ...rest] = lines.filter((line) => line !== null);
  return (
    <>
      {first === undefined ? null : <span className="text-foreground">{first}</span>}
      {rest.map((line) => (
        <span key={line} className="text-muted-foreground">
          {line}
        </span>
      ))}
    </>
  );
}

function sumTotals(groups: ReadonlyArray<ProviderSessionUsage>) {
  const totals = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  let otherTokens = 0;
  let countedTurns = 0;
  let incompleteTurns = 0;
  for (const { usage } of groups) {
    totals.uncachedInputTokens += usage.totals.uncachedInputTokens;
    totals.cachedInputTokens += usage.totals.cachedInputTokens;
    totals.cacheCreationTokens += usage.totals.cacheCreationTokens;
    totals.outputTokens += usage.totals.outputTokens;
    totals.reasoningTokens += usage.totals.reasoningTokens;
    otherTokens += usage.otherTokens;
    countedTurns += usage.countedTurns;
    incompleteTurns += usage.incompleteTurns;
  }
  return { totals, otherTokens, countedTurns, incompleteTurns };
}

/** Prices each provider group apart: a subscription's value and an API key's spend never add up. */
function priceGroups(
  groups: ReadonlyArray<ProviderSessionUsage>,
  estimate: UsageCostEstimate | null,
) {
  let index = 0;
  return groups.map((group) => {
    let costUsd = 0;
    let pricedRecords = 0;
    let unpricedTokens = group.usage.otherTokens;
    for (const { model, totals } of group.usage.byModel) {
      if (model === null) {
        unpricedTokens += sessionTotalTokens(totals);
        continue;
      }
      const record = index < MAX_ESTIMATE_RECORDS ? estimate?.records[index] : undefined;
      index += 1;
      if (record === undefined || record.costSource === "unpriced") {
        unpricedTokens += sessionTotalTokens(totals);
        continue;
      }
      costUsd += record.costUsd;
      pricedRecords += 1;
    }
    return { group, costUsd, pricedRecords, unpricedTokens };
  });
}

export function ThreadDetailsSession({
  environmentId,
  threadId,
  providers,
  activeProviderThread,
  providerThreads,
  providerTurns,
  liveUsage,
  continuity,
  modelChanged,
  backgroundTasks,
}: ThreadDetailsSessionInput & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  // Only Claude estimates its context; any other provider shows "Not reported" without asking.
  const breakdownQuery = useEnvironmentQuery(
    activeProviderThread?.driver === "claudeAgent"
      ? orchestrationEnvironment.contextBreakdown({ environmentId, input: { threadId } })
      : null,
  );
  const breakdownReport = breakdownQuery.data;
  const latestUsageAt = liveUsage?.updatedAt ?? null;
  const { dataUpdatedAt: breakdownAt, isPending: breakdownPending } = breakdownQuery;
  const refreshBreakdown = breakdownQuery.refresh;
  const hasBreakdown = breakdownReport !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the estimate lives in Claude's process; ask again when newer usage arrives (at most every 15s once one is shown)
  useEffect(() => {
    if (latestUsageAt === null || breakdownPending) return;
    const newerBy = Date.parse(latestUsageAt) - breakdownAt;
    if (newerBy <= 0 || (hasBreakdown && newerBy < 15_000)) return;
    refreshBreakdown();
  }, [latestUsageAt, breakdownAt, breakdownPending, hasBreakdown, refreshBreakdown]);
  const locale = useFormattingLocale();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const groups = sumSessionUsageByProvider(providerTurns, providerThreads);
  const overall = sumTotals(groups);
  const cache = derivePromptCacheStatus({
    driver: activeProviderThread?.driver,
    usage: liveUsage,
    continuity,
    modelChanged,
    nowMs,
  });
  const records = groups
    .flatMap(({ usage }) =>
      usage.byModel.flatMap(({ model, totals }) => (model === null ? [] : [{ model, totals }])),
    )
    .slice(0, MAX_ESTIMATE_RECORDS);
  const estimateQuery = useEnvironmentQuery(
    records.length > 0
      ? serverEnvironment.usageCostEstimate({ environmentId, input: { records } })
      : null,
  );
  const estimate = estimateQuery.data;
  const priced = priceGroups(groups, estimate);

  const tokenCount = (value: number) => value.toLocaleString(locale);
  const totalTokens = sessionTotalTokens(overall.totals) + overall.otherTokens;
  const tokensPartial = overall.incompleteTurns > 0;
  const providerFor = (instanceId: ProviderSessionUsage["providerInstanceId"]) =>
    providers.find((provider) => provider.instanceId === instanceId) ?? null;
  const providerLabel = (
    instanceId: ProviderSessionUsage["providerInstanceId"],
    driver: ProviderSessionUsage["driver"],
  ) => {
    const provider = providerFor(instanceId);
    return (
      provider?.displayName?.trim() ||
      (driver ? (providerClients.get(driver)?.label ?? driver) : null) ||
      gt`Unknown provider`
    );
  };
  const currency = (value: number) =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: value > 0 && value < 1 ? 3 : 2,
    }).format(value);
  const pricesSavedAt = estimate?.pricing.fetchedAt
    ? new Date(estimate.pricing.fetchedAt).toLocaleDateString(locale)
    : null;
  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const activeProviderName = activeProviderThread
    ? providerLabel(activeProviderThread.providerInstanceId, activeProviderThread.driver)
    : gt`This provider`;

  const continuityValue = {
    resumes: gt`Will try to resume`,
    handoff: gt`New session with summary`,
    freshSession: gt`Starts fresh`,
    providerUnavailable: gt`Provider unavailable`,
    ended: gt`Session ended`,
    uncertain: gt`May not resume`,
    noNativeSession: gt`No session yet`,
  }[continuity];
  const continuityDetail = {
    resumes: gt`T3's records point at a provider session the next message can resume. T3 has not checked that the provider still has it.`,
    handoff: gt`The next message starts another provider session and hands it a summary of this one.`,
    freshSession: gt`/clear is armed: the next message starts without the earlier conversation.`,
    providerUnavailable: gt`${{ provider: activeProviderName }} is disabled or unavailable, so the session cannot resume until it is back.`,
    ended: gt`The provider session was closed. The next message starts a new one.`,
    uncertain: gt`The provider session last ended with an error. Whether it resumes is decided when the next turn starts.`,
    noNativeSession: gt`No provider session has started for this thread yet.`,
  }[continuity];

  const expiry = cache?.expiry;
  const cacheValue =
    expiry === undefined
      ? gt`No turn yet`
      : expiry.kind === "likelyWarm"
        ? gt`Likely warm until about ${{ time: time(expiry.fullyWarmUntil ?? expiry.expiresAt) }}`
        : expiry.kind === "partlyWarm"
          ? gt`Partly warm until about ${{ time: time(expiry.expiresAt) }}`
          : expiry.kind === "expiring"
            ? gt`Expiring about ${{ time: time(expiry.expiresAt) }}`
            : expiry.kind === "likelyExpired"
              ? gt`Likely expired`
              : expiry.kind === "notUsed"
                ? gt`Not used by next message`
                : expiry.kind === "modelChanged"
                  ? gt`Won't apply: new model`
                  : expiry.kind === "unknown"
                    ? gt`Unknown`
                    : cache?.lastHitPercent != null
                      ? gt`${{ percent: cache.lastHitPercent }}% hit last turn`
                      : gt`Not reported`;
  const cacheDetail =
    expiry === undefined
      ? null
      : expiry.kind === "likelyWarm" ||
          expiry.kind === "partlyWarm" ||
          expiry.kind === "expiring" ||
          expiry.kind === "likelyExpired"
        ? gt`Estimated from the cache lifetime the last request reported, counted from when its reply began, so the real expiry is a little earlier. Not checked with the provider.`
        : expiry.kind === "notUsed"
          ? gt`The next message goes to a new provider session, which starts without this cache.`
          : expiry.kind === "modelChanged"
            ? gt`The next message uses a different model, which cannot read this model's cache.`
            : expiry.kind === "unknown"
              ? gt`The last request wrote no new cache entry, so no lifetime was reported. Reading the cache refreshes it, but T3 cannot tell for how long.`
              : gt`${{ provider: activeProviderName }} reports cache hits, not how long it keeps a cache.`;
  const partialCacheDetail =
    expiry?.kind === "likelyWarm" && expiry.fullyWarmUntil !== null
      ? gt`Tool definitions are cached for 5 minutes, so after that only the rest of the prompt stays cached, until about ${{ time: time(expiry.expiresAt) }}.`
      : expiry?.kind === "partlyWarm"
        ? gt`Tool definitions were cached for 5 minutes and have expired. The rest of the prompt may still be cached.`
        : null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-session-heading"
      title={gt`Session`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({
            context: "thread details row label: whether the next message resumes",
          })`Resume`}
          fill={null}
          tone={null}
          value={continuityValue}
          description={[continuityDetail]}
          tooltip={<TooltipLines lines={[continuityValue, continuityDetail]} />}
        />
        <UsageRow
          label={gt({ context: "thread details row label: provider prompt cache" })`Prompt cache`}
          fill={null}
          tone={null}
          value={cacheValue}
          description={cacheDetail === null ? [] : [cacheDetail]}
          tooltip={
            <TooltipLines
              lines={[
                cacheValue,
                cacheDetail,
                partialCacheDetail,
                cache?.lastHitPercent != null && expiry?.kind !== "notReported"
                  ? gt`Last turn read ${{ percent: cache.lastHitPercent }}% of its input from cache.`
                  : null,
                gt`Providers offer no way to keep a cache warm without sending a turn.`,
              ]}
            />
          }
        />
        {overall.countedTurns > 0 || tokensPartial ? (
          <UsageRow
            label={gt({
              context: "thread details row label: tokens billed in this thread",
            })`Tokens`}
            fill={null}
            tone={null}
            value={`${tokensPartial ? "≥ " : ""}${formatContextWindowTokens(totalTokens, locale)}`}
            tooltip={
              <TooltipLines
                lines={[
                  gt`${{ count: tokenCount(totalTokens) }} tokens across this thread's provider turns`,
                  gt`Input: ${{ count: tokenCount(overall.totals.uncachedInputTokens) }}`,
                  gt`Cache reads: ${{ count: tokenCount(overall.totals.cachedInputTokens) }}`,
                  gt`Cache writes: ${{ count: tokenCount(overall.totals.cacheCreationTokens) }}`,
                  overall.totals.reasoningTokens > 0
                    ? gt`Output: ${{ count: tokenCount(overall.totals.outputTokens) }}, ${{ reasoning: tokenCount(overall.totals.reasoningTokens) }} reasoning`
                    : gt`Output: ${{ count: tokenCount(overall.totals.outputTokens) }}`,
                  overall.otherTokens > 0
                    ? gt`Subagents and compaction: ${{ count: tokenCount(overall.otherTokens) }}`
                    : null,
                  tokensPartial
                    ? gt`${plural(
                        { count: overall.incompleteTurns },
                        {
                          one: part`${{ count: overall.incompleteTurns }} turn reported usage only in part, so the total is a minimum.`,
                          other: part`${{ count: overall.incompleteTurns }} turns reported usage only in part, so the total is a minimum.`,
                        },
                      )}`
                    : null,
                  gt`Delegated tasks are counted in their own threads.`,
                ]}
              />
            }
          />
        ) : null}
        {priced.map(({ group, costUsd, pricedRecords, unpricedTokens }) => {
          if (group.usage.countedTurns === 0) return null;
          const billing = providerBillingBasis(providerFor(group.providerInstanceId));
          const name = providerLabel(group.providerInstanceId, group.driver);
          const single = priced.length === 1;
          const label =
            billing === "subscription"
              ? single
                ? gt({
                    context: "thread details row label: API list-price value of subscription usage",
                  })`API equivalent`
                : gt({
                    context:
                      "thread details row label: API list-price value of one provider's subscription usage",
                  })`API equivalent, ${{ provider: name }}`
              : single
                ? gt({ context: "thread details row label: estimated API cost" })`Est. cost`
                : gt({
                    context: "thread details row label: one provider's estimated API cost",
                  })`Est. cost, ${{ provider: name }}`;
          const value =
            estimate === null
              ? estimateQuery.error !== null || records.length === 0
                ? gt`Unavailable`
                : gt`…`
              : pricedRecords === 0
                ? gt`Unpriced`
                : `≥ ${currency(costUsd)}`;
          return (
            <UsageRow
              key={group.providerInstanceId ?? "unknown"}
              label={label}
              fill={null}
              tone={null}
              value={value}
              opensUsage={estimate !== null && pricedRecords === 0}
              description={[
                billing === "subscription"
                  ? gt`Not a bill. Your subscription covers these requests.`
                  : gt`A lower-bound estimate at list prices, not a bill.`,
              ]}
              tooltip={
                <TooltipLines
                  lines={[
                    billing === "subscription"
                      ? gt`Not a bill. ${{ provider: name }} usage is covered by your subscription; this is the least the same tokens would cost at API list prices.`
                      : billing === "apiKey"
                        ? gt`The least ${{ provider: name }} usage would cost at API list prices. Your provider's invoice is what you pay.`
                        : gt`The least ${{ provider: name }} usage would cost at API list prices. T3 does not know how this login is billed.`,
                    estimateQuery.error !== null ? estimateQuery.error : null,
                    estimate !== null && pricedRecords === 0
                      ? gt`No saved price for these models. Open Usage to load prices.`
                      : null,
                    unpricedTokens > 0
                      ? gt`${{ count: tokenCount(unpricedTokens) }} tokens could not be priced and are left out.`
                      : null,
                    gt`A lower bound: long-context and priority surcharges are left out, and every cache write is priced at the 5-minute rate.`,
                    pricesSavedAt !== null ? gt`Prices saved ${{ date: pricesSavedAt }}.` : null,
                  ]}
                />
              }
            />
          );
        })}
        <ThreadDetailsContextBreakdown
          driver={activeProviderThread?.driver ?? null}
          breakdown={breakdownReport ? contextBreakdownFromReport(breakdownReport) : null}
          latestUsageAt={liveUsage?.updatedAt ?? null}
        />
        <UsageRow
          label={gt({
            context: "thread details row label: background tasks still running",
          })`Background`}
          fill={null}
          tone={null}
          value={backgroundTasks > 0 ? gt`${{ count: backgroundTasks }} running` : gt`None`}
          tooltip={
            <TooltipLines
              lines={[
                backgroundTasks > 0
                  ? gt`${plural(
                      { count: backgroundTasks },
                      {
                        one: part`${{ count: backgroundTasks }} background task will report into the next turn.`,
                        other: part`${{ count: backgroundTasks }} background tasks will report into the next turn.`,
                      },
                    )}`
                  : gt`No background tasks are running.`,
              ]}
            />
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}
