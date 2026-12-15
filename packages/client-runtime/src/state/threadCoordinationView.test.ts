import { RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveThreadCoordinationView } from "./threadCoordinationView.ts";

type Shell = Parameters<typeof deriveThreadCoordinationView>[1][number];

const id = (value: string) => ThreadId.make(value);

function shell(
  key: string,
  overrides: {
    readonly coordinator?: string;
    readonly run?: { readonly status: string; readonly completedAt: string | null };
    readonly lastVisitedAt?: string | null;
    readonly archived?: boolean;
    readonly sideChatOf?: string;
  } = {},
): Shell {
  return {
    id: id(key),
    title: `Thread ${key}`,
    lineage: {
      parentThreadId: overrides.sideChatOf === undefined ? null : id(overrides.sideChatOf),
      relationshipToParent: null,
      rootThreadId: id(key),
      ...(overrides.sideChatOf === undefined ? {} : { sideChat: true }),
    },
    archivedAt: overrides.archived ? "2026-12-10T00:00:00.000Z" : null,
    ...(overrides.coordinator === undefined
      ? {}
      : {
          coordination: {
            coordinatorThreadId: id(overrides.coordinator),
            setAt: "2026-12-01T00:00:00.000Z",
          },
        }),
    latestRun:
      overrides.run === undefined
        ? null
        : ({
            runId: RunId.make(`run-${key}`),
            status: overrides.run.status,
            requestedAt: null,
            startedAt: null,
            completedAt: overrides.run.completedAt,
            assistantMessageId: null,
          } as Shell["latestRun"]),
    ...(overrides.lastVisitedAt === undefined ? {} : { lastVisitedAt: overrides.lastVisitedAt }),
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    remoteWorking: false,
    pendingBackgroundTasks: [],
  } as unknown as Shell;
}

describe("deriveThreadCoordinationView", () => {
  it("lists a coordinator's threads with passive reports, new ones first", () => {
    const master = shell("master", { lastVisitedAt: "2026-12-12T00:00:00.000Z" });
    const view = deriveThreadCoordinationView(master, [
      master,
      shell("old", {
        coordinator: "master",
        run: { status: "completed", completedAt: "2026-12-11T00:00:00.000Z" },
      }),
      shell("fresh", {
        coordinator: "master",
        run: { status: "failed", completedAt: "2026-12-13T00:00:00.000Z" },
      }),
      shell("running", {
        coordinator: "master",
        run: { status: "running", completedAt: null },
      }),
      shell("elsewhere", { coordinator: "other" }),
      // A side chat forked before forks stopped inheriting the link is never listed.
      shell("side", { coordinator: "master", sideChatOf: "old" }),
      shell("plain"),
    ]);
    expect(view.coordinator).toBeNull();
    expect(view.newReportCount).toBe(1);
    expect(
      view.reports.map(({ threadId, newSinceVisit, finishedStatus }) => [
        threadId,
        newSinceVisit,
        finishedStatus,
      ]),
    ).toEqual([
      [id("fresh"), true, "failed"],
      [id("old"), false, "completed"],
      [id("running"), false, null],
    ]);
  });

  it("names the coordinator of a coordinated thread, and says when it is unavailable", () => {
    const master = shell("master");
    const child = shell("child", { coordinator: "master" });
    expect(deriveThreadCoordinationView(child, [master, child]).coordinator).toEqual({
      threadId: id("master"),
      title: "Thread master",
    });
    expect(deriveThreadCoordinationView(child, [child]).coordinator).toEqual({
      threadId: id("master"),
      title: null,
    });
  });

  it("shows nothing for a thread with no coordination", () => {
    const plain = shell("plain");
    expect(deriveThreadCoordinationView(plain, [plain, shell("other")])).toEqual({
      coordinator: null,
      reports: [],
      newReportCount: 0,
    });
  });

  it("treats every finished report as new until the coordinator is first opened", () => {
    const master = shell("master");
    const view = deriveThreadCoordinationView(master, [
      shell("a", {
        coordinator: "master",
        run: { status: "completed", completedAt: "2026-12-11T00:00:00.000Z" },
      }),
    ]);
    expect(view.newReportCount).toBe(1);
  });
});
