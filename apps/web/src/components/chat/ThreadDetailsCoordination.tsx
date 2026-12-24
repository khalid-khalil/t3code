import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATED_THREADS_LIMIT,
  type OrchestrationV2CoordinationAssignment,
  type OrchestrationV2ThreadCoordinationChange,
} from "@t3tools/contracts/orchestrationV2";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  openCoordinateUnderDialog,
  useApplyCoordinationChange,
  withThreadTitles,
} from "../coordination/coordinationActions";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  deriveThreadCoordinationView,
  type CoordinatedThreadReport,
} from "@t3tools/client-runtime/state/thread-coordination";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { MoreHorizontalIcon, Unlink2Icon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { useProjects, useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { canCoordinateThread } from "../coordination/coordinateUnder.logic";
import { toastManager } from "../ui/toast";
import { AssignWorkDialog } from "./coordination/AssignWorkDialog";
import { CoordinationStatus } from "./coordination/CoordinationStatus";
import { CoordinationWorkList } from "./coordination/CoordinationWorkList";
import {
  effectiveWakeOnResult,
  linkedByAgentThreadId,
  splitCoordinationWork,
  THREAD_STATUS_LABEL,
  threadStatusTone,
} from "./coordination/coordinationWork.logic";
import { useCoordinationWork } from "./coordination/useCoordinationWork";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_LABEL_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const COLLAPSED_COUNT = 8;
const COLLAPSED_WORK_COUNT = 5;
const NO_THREAD_IDS: ReadonlyArray<ThreadId> = [];

function SubHeading({
  children,
  actions,
}: {
  readonly children: string;
  readonly actions?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-2 px-2.5 pt-1.5">
      <h4 className="min-w-0 truncate text-2xs font-medium text-muted-foreground">{children}</h4>
      {actions}
    </div>
  );
}

/**
 * Where a thread sits among coordinated threads: its coordinator and the chain above it, the
 * threads under it, the work sent between them, and whether results wake it. Linking grants no
 * access. The link rules and the send checks stay on the server; this shows what it refuses.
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
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const [expanded, setExpanded] = useState(false);
  const [workExpanded, setWorkExpanded] = useState(false);
  const [assignTarget, setAssignTarget] = useState<{ readonly initial: ThreadId | null } | null>(
    null,
  );
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [linkBusy, setLinkBusy] = useState(false);
  const [wakeSaving, setWakeSaving] = useState(false);
  const wakeSwitchId = useId();
  const [wakeOverride, setWakeOverride] = useState<{
    readonly value: boolean;
    readonly settledAt: number | null;
  } | null>(null);
  const canOperate = useAtomValue(
    orchestrationEnvironment.assignCoordinationWork.permissionAtom(environmentId),
  );
  const cancelWork = useOrchestrationCommand(orchestrationEnvironment.cancelCoordinationWork, {
    reportFailure: false,
  });
  const deliverResults = useOrchestrationCommand(
    orchestrationEnvironment.deliverCoordinationResults,
    { reportFailure: false },
  );
  const acknowledgeResults = useOrchestrationCommand(
    orchestrationEnvironment.acknowledgeCoordinationResults,
    { reportFailure: false },
  );
  const setSettings = useOrchestrationCommand(orchestrationEnvironment.setCoordinationSettings, {
    reportFailure: false,
  });
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const shells = useQuietThreadShells();
  const projects = useProjects();
  const work = useCoordinationWork(environmentId, threadId);
  // The shell leaves out older settled and archived threads, so the server lists the full set.
  const coordinated = useEnvironmentQuery(
    thread === null
      ? null
      : orchestrationEnvironment.coordinatedThreads({
          environmentId,
          input: { coordinatorThreadId: threadId },
        }),
  );
  const applyChange = useApplyCoordinationChange(() => coordinated.refresh());
  const sameEnvironment = shells.filter((shell) => shell.environmentId === environmentId);
  const byId = new Map(
    (coordinated.data?.threads ?? []).map((raw) => {
      const presented = presentThreadShell(environmentId, raw);
      return [presented.id, presented] as const;
    }),
  );
  // Live shells are fresher than the fetch, including a thread unlinked since it ran.
  for (const shell of sameEnvironment) byId.set(shell.id, shell);
  const view = thread === null ? null : deriveThreadCoordinationView(thread, [...byId.values()]);
  const assignments = work.data?.assignments ?? [];
  const split = splitCoordinationWork(threadId, assignments);
  // Titles include archived threads; a deleted thread is absent.
  const missingIds = [
    ...new Set([
      ...(view?.chain.map((link) => link.threadId) ?? NO_THREAD_IDS),
      ...assignments.flatMap((assignment) => [
        assignment.coordinatorThreadId,
        assignment.childThreadId,
      ]),
      ...(view?.link?.setBy?.threadId ? [view.link.setBy.threadId] : NO_THREAD_IDS),
    ]),
  ]
    .filter((id) => id !== threadId && !byId.has(id))
    .toSorted();
  const fetchedTitles = useEnvironmentQuery(
    missingIds.length === 0
      ? null
      : orchestrationEnvironment.threadTitles({ environmentId, input: { threadIds: missingIds } }),
  ).data;
  if (thread === null || view === null) return null;

  const titleOf = (id: ThreadId): string | null =>
    byId.get(id)?.title ?? fetchedTitles?.[id] ?? null;
  const projectName = (projectId: string | null): string | null =>
    projectId === null || projectId === thread.projectId
      ? null
      : (projects.find(
          (project) => project.environmentId === environmentId && project.id === projectId,
        )?.title ?? null);
  const open = (target: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, target)),
    });
  const refreshAll = () => {
    work.refresh();
    coordinated.refresh();
  };
  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) =>
    toastManager.add({
      type: "error",
      title,
      description: withThreadTitles(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
        shells,
      ),
    });

  // Every change states what it expects, so a stale panel is refused instead of overwriting.
  const apply = async (
    changes: ReadonlyArray<OrchestrationV2ThreadCoordinationChange>,
    done: string,
  ) => {
    if (linkBusy) return;
    setLinkBusy(true);
    const error = await applyChange(environmentId, changes, done);
    setLinkBusy(false);
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: gt`Coordination was not changed`,
        description: error,
      });
    }
  };

  const withBusy = async (
    ids: ReadonlyArray<string>,
    run: () => Promise<Parameters<typeof squashAtomCommandFailure>[0] | null>,
    errorTitle: string,
  ) => {
    setBusyIds((current) => new Set([...current, ...ids]));
    const failure = await run();
    setBusyIds((current) => new Set([...current].filter((id) => !ids.includes(id))));
    if (failure !== null) fail(errorTitle, failure);
    work.refresh();
  };
  const deliver = (assignment: OrchestrationV2CoordinationAssignment) =>
    void withBusy(
      [assignment.id],
      async () => {
        const result = await deliverResults({
          environmentId,
          input: { assignmentIds: [assignment.id] },
        });
        if (result._tag === "Failure") return result;
        toastManager.add({ type: "success", title: gt`Result sent to the coordinator` });
        return null;
      },
      gt`The result was not sent`,
    );
  const acknowledge = (assignment: OrchestrationV2CoordinationAssignment) =>
    void withBusy(
      [assignment.id],
      async () => {
        const result = await acknowledgeResults({
          environmentId,
          input: { assignmentIds: [assignment.id] },
        });
        return result._tag === "Failure" ? result : null;
      },
      gt`The result was not marked read`,
    );
  const cancel = (assignment: OrchestrationV2CoordinationAssignment) =>
    void withBusy(
      [assignment.id],
      async () => {
        const result = await cancelWork({
          environmentId,
          input: { assignmentIds: [assignment.id] },
        });
        return result._tag === "Failure" ? result : null;
      },
      gt`The work was not cancelled`,
    );
  const wakeOnResult = effectiveWakeOnResult(
    wakeOverride,
    work.data?.settings.wakeOnResult ?? false,
    work.dataUpdatedAt,
  );
  const changeWake = async (value: boolean) => {
    if (wakeSaving) return;
    setWakeSaving(true);
    setWakeOverride({ value, settledAt: null });
    const result = await setSettings({
      environmentId,
      input: { coordinatorThreadId: threadId, wakeOnResult: value },
    });
    setWakeSaving(false);
    if (result._tag === "Failure") {
      setWakeOverride(null);
      fail(gt`The setting was not saved`, result);
      return;
    }
    setWakeOverride({ value, settledAt: Date.now() });
    work.refresh();
  };

  const directChildren = view.reports.filter((report) => report.depth === 1);
  const assignable = directChildren
    .filter((report) => !report.archived)
    .map((report) => ({ id: report.threadId, title: report.title }));
  const coordinatesOthers = view.reports.length > 0 || split.sent.length > 0;
  const loadError = work.error ?? coordinated.error;
  const loading = work.data === null && work.isPending;
  const hasNothing = view.coordinator === null && !coordinatesOthers && split.received.length === 0;
  const shown = expanded ? view.reports : view.reports.slice(0, COLLAPSED_COUNT);
  const hidden = view.reports.length - shown.length;
  const allWork = [...split.sent, ...split.received].toSorted((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
  const shownWork = workExpanded ? allWork : allWork.slice(0, COLLAPSED_WORK_COUNT);
  const hiddenWork = allWork.length - shownWork.length;
  const changeLabel = view.coordinator === null ? gt`Coordinate under…` : gt`Change…`;
  const linkedBy = linkedByAgentThreadId(view.link?.setBy);
  const linkedWhen = view.link ? formatRelativeTimeLabel(view.link.setAt, m, nowMs) : "";
  const linkedByText =
    linkedBy === null
      ? gt`Linked by you ${{ when: linkedWhen }}`
      : linkedBy === "unknown" || titleOf(linkedBy) === null
        ? gt`Linked by an agent ${{ when: linkedWhen }}`
        : gt`Linked by agent ${{ title: titleOf(linkedBy) ?? "" }} ${{ when: linkedWhen }}`;
  const coordinatorTitle = view.coordinator
    ? (view.coordinator.title ?? titleOf(view.coordinator.threadId))
    : null;

  const changeButton =
    canOperate && canCoordinateThread(thread) ? (
      <ThreadDetailsControl
        part={view.coordinator === null ? "row" : "meta"}
        size="xs"
        variant="ghost-muted"
        className={view.coordinator === null ? "w-full justify-start" : undefined}
        disabled={linkBusy}
        onClick={() => openCoordinateUnderDialog({ environmentId, threadId })}
      >
        {changeLabel}
      </ThreadDetailsControl>
    ) : null;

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
      {loadError !== null && work.data === null ? (
        <div className="flex flex-col items-start gap-1 px-2.5 py-1.5">
          <p role="alert" className="text-xs text-destructive-foreground">
            {gt`Coordination could not be loaded. ${{ reason: loadError }}`}
          </p>
          <ThreadDetailsControl part="meta" onClick={refreshAll}>
            <T>Try again</T>
          </ThreadDetailsControl>
        </div>
      ) : null}

      {view.coordinator === null ? null : (
        <div className="flex flex-col">
          <SubHeading>{gt`Coordinator`}</SubHeading>
          {view.chain.length > 1 ? (
            <nav aria-label={gt`Coordination chain`} className="px-2.5 pb-1">
              <ol className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                {view.chain.map((link) => (
                  <li key={link.threadId} className="flex min-w-0 items-center gap-1">
                    <button
                      type="button"
                      className="max-w-40 cursor-pointer truncate rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      onClick={() => open(link.threadId)}
                    >
                      {link.title ?? titleOf(link.threadId) ?? gt`Another thread`}
                    </button>
                    <span aria-hidden>›</span>
                  </li>
                ))}
                <li aria-current="location" className="min-w-0 max-w-40 truncate text-foreground">
                  {thread.title}
                </li>
              </ol>
            </nav>
          ) : null}
          <ThreadDetailsControl
            part="row"
            multiline
            className="w-full flex-col items-start"
            disabled={coordinatorTitle === null}
            onClick={() => view.coordinator && open(view.coordinator.threadId)}
          >
            <span className={cn("w-full min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              {coordinatorTitle ?? gt`Another thread, not available`}
            </span>
            <span className="mt-0.5 flex w-full min-w-0 items-center gap-1.5 text-xs font-normal text-muted-foreground">
              <CoordinationStatus
                tone={threadStatusTone(view.coordinator.status)}
                label={m(THREAD_STATUS_LABEL[view.coordinator.status ?? "unknown"])}
              />
              {projectName(view.coordinator.projectId) === null ? null : (
                <span className="truncate">· {projectName(view.coordinator.projectId)}</span>
              )}
            </span>
          </ThreadDetailsControl>
          <p className="px-2.5 pb-0.5 text-xs text-muted-foreground">{linkedByText}</p>
          <div className="flex items-center gap-1 px-1.5">
            {changeButton}
            {canOperate ? (
              <ThreadDetailsControl
                part="meta"
                disabled={linkBusy}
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
                    gt`Coordination stopped`,
                  )
                }
              >
                <T>Stop coordination</T>
              </ThreadDetailsControl>
            ) : null}
          </div>
        </div>
      )}

      {view.coordinator === null && !hasNothing ? changeButton : null}

      {view.reports.length === 0 ? null : (
        <div className="flex flex-col">
          <SubHeading
            actions={
              assignable.length === 0 || !canOperate ? null : (
                <ThreadDetailsControl
                  part="meta"
                  onClick={() => setAssignTarget({ initial: null })}
                >
                  <T>Assign work…</T>
                </ThreadDetailsControl>
              )
            }
          >
            {gt`Coordinated threads`}
          </SubHeading>
          <ul className="flex flex-col" aria-label={gt`Coordinated threads`}>
            {shown.map((report: CoordinatedThreadReport) => {
              const project = projectName(report.projectId);
              const openCount = split.openCountByChild.get(report.threadId) ?? 0;
              return (
                <li
                  key={report.threadId}
                  className={cn("flex min-w-0 items-center", report.depth === 2 && "ps-4")}
                >
                  <ThreadDetailsControl
                    part="row"
                    multiline
                    className="min-w-0 flex-1 flex-col items-start"
                    onClick={() => open(report.threadId)}
                  >
                    <span
                      className={cn("w-full min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
                    >
                      {report.title}
                    </span>
                    <span className="mt-0.5 flex w-full min-w-0 items-center gap-1.5 text-xs font-normal text-muted-foreground">
                      <CoordinationStatus
                        tone={threadStatusTone(report.status)}
                        label={m(THREAD_STATUS_LABEL[report.status])}
                      />
                      {project === null ? null : <span className="truncate">· {project}</span>}
                      {openCount === 0 ? null : (
                        <span className="shrink-0">· {gt`${{ count: openCount }} open`}</span>
                      )}
                      {report.newSinceVisit ? (
                        <span className="shrink-0 font-medium text-foreground">· {gt`New`}</span>
                      ) : null}
                    </span>
                  </ThreadDetailsControl>
                  <Menu>
                    <MenuTrigger
                      render={
                        <ThreadDetailsControl
                          part="icon"
                          aria-label={gt`Actions for ${{ title: report.title }}`}
                        />
                      }
                    >
                      <MoreHorizontalIcon aria-hidden className="size-4" />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem onClick={() => open(report.threadId)}>
                        <T>Open</T>
                      </MenuItem>
                      {canOperate && report.depth === 1 && !report.archived ? (
                        <MenuItem onClick={() => setAssignTarget({ initial: report.threadId })}>
                          <T>Assign work…</T>
                        </MenuItem>
                      ) : null}
                      {canOperate ? (
                        <MenuItem
                          disabled={linkBusy}
                          onClick={() =>
                            void apply(
                              [
                                {
                                  threadId: report.threadId,
                                  coordinatorThreadId: null,
                                  expectedCoordinatorThreadId: report.coordinatorThreadId,
                                },
                              ],
                              gt`Coordination stopped`,
                            )
                          }
                        >
                          <Unlink2Icon aria-hidden />
                          <T>Stop coordination</T>
                        </MenuItem>
                      ) : null}
                    </MenuPopup>
                  </Menu>
                </li>
              );
            })}
          </ul>
          {coordinated.data?.truncated ? (
            <p className="px-2.5 pt-1 text-xs text-muted-foreground">
              {gt`Only the ${{ count: COORDINATED_THREADS_LIMIT }} most recently active coordinated threads are listed.`}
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
        </div>
      )}

      {loading || allWork.length > 0 ? (
        <div className="flex flex-col">
          <SubHeading>
            {split.unreadCount > 0 ? gt`Work · ${{ count: split.unreadCount }} unread` : gt`Work`}
          </SubHeading>
          {loading ? (
            <div className="flex flex-col gap-2 px-2.5 py-1.5" aria-busy="true">
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-3 w-full" />
            </div>
          ) : (
            <CoordinationWorkList
              threadId={threadId}
              assignments={shownWork}
              titleOf={titleOf}
              busyIds={busyIds}
              canOperate={canOperate}
              onDeliver={deliver}
              onAcknowledge={acknowledge}
              onCancel={cancel}
            />
          )}
          {hiddenWork > 0 || workExpanded ? (
            <ThreadDetailsControl
              part="row"
              size="xs"
              variant="ghost-muted"
              className="w-full justify-start"
              aria-expanded={workExpanded}
              onClick={() => setWorkExpanded((value) => !value)}
            >
              {workExpanded ? gt`Show less` : gt`Show ${{ count: hiddenWork }} more`}
            </ThreadDetailsControl>
          ) : null}
          {work.data?.truncated ? (
            <p className="px-2.5 pt-1 text-xs text-muted-foreground">
              {gt`Only the most recent work is listed.`}
            </p>
          ) : null}
        </div>
      ) : null}

      {coordinatesOthers ? (
        <div className="flex items-start justify-between gap-3 px-2.5 pt-2">
          <label htmlFor={wakeSwitchId} className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground/80">
              <T>Wake this thread when a result arrives</T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>
                Off: results wait here and in the coordination tools. On: each result is sent as a
                message, and a busy thread gets it after its current turn.
              </T>
            </span>
          </label>
          <Switch
            id={wakeSwitchId}
            size="sm"
            checked={wakeOnResult}
            disabled={work.data === null || !canOperate || wakeSaving}
            onCheckedChange={(value) => void changeWake(value)}
          />
        </div>
      ) : null}

      {hasNothing && loadError === null && !loading ? (
        <div className="flex flex-col gap-1.5 px-2.5 py-1">
          <p className="text-xs/relaxed text-muted-foreground">
            <T>
              Coordination lets one thread keep track of others and send them work. Put this thread
              under a coordinator, or choose Coordinate under… in a thread's menu to put another
              thread under it. A link never gives a thread access to another thread's files or
              tools.
            </T>
          </p>
          {changeButton}
        </div>
      ) : null}

      {assignTarget === null ? null : (
        <AssignWorkDialog
          environmentId={environmentId}
          coordinatorThreadId={threadId}
          coordinatorTitle={thread.title}
          threads={assignable}
          initialThreadId={assignTarget.initial}
          onClose={() => setAssignTarget(null)}
          onAssigned={work.refresh}
        />
      )}
    </ThreadDetailsSection>
  );
}
