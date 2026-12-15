import {
  isListedThreadLineage,
  type EnvironmentId,
  type OrchestrationV2ThreadCoordinationChange,
  type ThreadId,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadCoordinationView,
  type CoordinatedThreadReport,
} from "@t3tools/client-runtime/state/thread-coordination";
import { invertThreadCoordinationChanges } from "@t3tools/shared/threadCoordination";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_LABEL_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const COLLAPSED_COUNT = 8;
// Coordinators offered by the menu; the most recently active come first.
const COORDINATOR_CHOICES = 15;

function statusDotClass(report: CoordinatedThreadReport): string {
  if (report.status === "approval" || report.status === "input" || report.status === "action") {
    return "bg-amber-500";
  }
  if (report.status === "working" || report.status === "preparing") return "bg-sky-500";
  if (report.status === "failed" || report.finishedStatus === "failed") return "bg-red-500";
  if (report.finishedStatus === "completed") return "bg-emerald-500";
  return "bg-muted-foreground";
}

/**
 * A coordinator and the threads under it. This is the user's explicit coordination relation,
 * not lineage: it lists, opens, links and unlinks threads, and never sends or wakes anything.
 */
export function ThreadDetailsCoordination({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const applyCoordination = useOrchestrationCommand(threadEnvironment.applyCoordination, {
    reportFailure: false,
  });
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const shells = useQuietThreadShells();
  const coordinatorThreadId = thread?.coordination?.coordinatorThreadId ?? null;
  // The shell leaves out older settled and archived threads, so the server lists the full set.
  // A coordinated thread cannot coordinate, so it never asks.
  const fetched = useEnvironmentQuery(
    thread === null || coordinatorThreadId !== null
      ? null
      : orchestrationEnvironment.coordinatedThreads({
          environmentId,
          input: { coordinatorThreadId: threadId },
        }),
  ).data;
  // Titles include archived threads; a deleted coordinator is absent.
  const coordinatorTitles = useEnvironmentQuery(
    coordinatorThreadId === null
      ? null
      : orchestrationEnvironment.threadTitles({
          environmentId,
          input: { threadIds: [coordinatorThreadId] },
        }),
  ).data;
  if (thread === null) return null;
  const sameEnvironment = shells.filter((shell) => shell.environmentId === environmentId);
  const byId = new Map(
    (fetched?.threads ?? []).map((raw) => {
      const presented = presentThreadShell(environmentId, raw);
      return [presented.id, presented] as const;
    }),
  );
  // Live shells are fresher than the fetch, including a thread unlinked since it ran.
  for (const shell of sameEnvironment) byId.set(shell.id, shell);
  const view = deriveThreadCoordinationView(thread, [...byId.values()]);
  const coordinatorTitle =
    view.coordinator === null
      ? null
      : (view.coordinator.title ??
        (coordinatorTitles ? (coordinatorTitles[view.coordinator.threadId] ?? null) : undefined));
  const choices =
    coordinatorThreadId === null && view.reports.length === 0
      ? sameEnvironment
          .filter(
            (candidate) =>
              candidate.id !== threadId &&
              candidate.projectId === thread.projectId &&
              candidate.archivedAt === null &&
              !candidate.coordination &&
              isListedThreadLineage(candidate.lineage),
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
          .slice(0, COORDINATOR_CHOICES)
      : [];

  const open = (target: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, target)),
    });
  // Every change states what it expects, so a stale panel is refused instead of overwriting.
  const apply = async (
    changes: ReadonlyArray<OrchestrationV2ThreadCoordinationChange>,
    done: string,
  ) => {
    const result = await applyCoordination({
      environmentId,
      // A fresh command id each time, so a change refused for being stale can be retried.
      input: { threadId: changes[0]!.threadId, changes },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Coordination was not changed`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
      });
      return;
    }
    const undo = invertThreadCoordinationChanges(changes);
    toastManager.add({
      type: "success",
      title: done,
      ...(undo.length === 0
        ? {}
        : {
            actionProps: {
              children: gt`Undo`,
              onClick: () => void apply(undo, gt`Coordination change undone`),
            },
          }),
    });
  };

  if (view.coordinator === null && view.reports.length === 0 && choices.length === 0) return null;
  const shown = expanded ? view.reports : view.reports.slice(0, COLLAPSED_COUNT);
  const hidden = view.reports.length - shown.length;

  return (
    <ThreadDetailsSection
      headingId="thread-details-coordination-heading"
      title={
        view.newReportCount > 0
          ? gt`Coordination · ${{ count: view.newReportCount }} new`
          : gt`Coordination`
      }
      data-thread-coordination-panel
    >
      {view.coordinator === null ? null : (
        <>
          <ThreadDetailsControl
            part="row"
            className="w-full justify-start"
            disabled={!coordinatorTitle}
            onClick={() => view.coordinator && open(view.coordinator.threadId)}
          >
            <span className={cn("min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              {coordinatorTitle
                ? gt`Coordinated by ${{ title: coordinatorTitle }}`
                : coordinatorTitle === null
                  ? gt`Coordinator deleted`
                  : gt`Coordinated by another thread`}
            </span>
          </ThreadDetailsControl>
          <ThreadDetailsControl
            part="row"
            size="xs"
            variant="ghost-muted"
            className="w-full justify-start"
            onClick={() =>
              view.coordinator &&
              void apply(
                [
                  {
                    threadId,
                    coordinatorThreadId: null,
                    expectedCoordinatorThreadId: view.coordinator.threadId,
                  },
                ],
                gt`Removed from coordination`,
              )
            }
          >
            {gt`Remove from coordination`}
          </ThreadDetailsControl>
        </>
      )}
      {choices.length === 0 ? null : (
        <Menu>
          <MenuTrigger
            render={
              <ThreadDetailsControl
                part="row"
                size="xs"
                variant="ghost-muted"
                className="w-full justify-start"
              />
            }
          >
            {gt`Coordinate under…`}
          </MenuTrigger>
          <MenuPopup align="start">
            {choices.map((choice) => (
              <MenuItem
                key={choice.id}
                onClick={() =>
                  void apply(
                    [
                      {
                        threadId,
                        coordinatorThreadId: choice.id,
                        expectedCoordinatorThreadId: null,
                      },
                    ],
                    gt`Coordinated by ${{ title: choice.title }}`,
                  )
                }
              >
                {choice.title}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      )}
      {view.reports.length === 0 ? null : (
        <ul className="flex flex-col" aria-label={gt`Coordinated threads`}>
          {shown.map((report) => (
            <li key={report.threadId} className="min-w-0">
              <ThreadDetailsControl
                part="row"
                className="w-full justify-start"
                onClick={() => open(report.threadId)}
              >
                <span
                  aria-hidden
                  className={cn("size-2 shrink-0 rounded-full", statusDotClass(report))}
                />
                <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                  {report.title}
                </span>
                {report.newSinceVisit ? (
                  <span className="shrink-0 text-xs font-medium text-foreground">{gt`New`}</span>
                ) : null}
              </ThreadDetailsControl>
            </li>
          ))}
        </ul>
      )}
      {fetched?.truncated ? (
        <p className="px-2.5 pt-1 text-xs text-muted-foreground">
          {gt`Only the 500 most recently active coordinated threads are listed.`}
        </p>
      ) : null}
      {hidden > 0 || expanded ? (
        <ThreadDetailsControl
          part="row"
          size="xs"
          variant="ghost-muted"
          className="w-full justify-start"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? gt`Show less` : gt`Show ${{ count: hidden }} more`}
        </ThreadDetailsControl>
      ) : null}
    </ThreadDetailsSection>
  );
}
