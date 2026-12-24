import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
    readonly projectId?: string;
    readonly setBy?: { readonly actor: "user" | "agent"; readonly threadId?: string };
  } = {},
): Shell {
  return {
    id: id(key),
    projectId: ProjectId.make(overrides.projectId ?? "project-a"),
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
            ...(overrides.setBy === undefined
              ? {}
              : {
                  setBy: {
                    actor: overrides.setBy.actor,
                    ...(overrides.setBy.threadId === undefined
                      ? {}
                      : { threadId: id(overrides.setBy.threadId) }),
                  },
                }),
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

  it("counts only direct threads as new, though threads below them are listed", () => {
    const master = shell("master", { lastVisitedAt: "2026-12-12T00:00:00.000Z" });
    const done = { status: "completed", completedAt: "2026-12-13T00:00:00.000Z" };
    const view = deriveThreadCoordinationView(master, [
      master,
      shell("section", { coordinator: "master" }),
      shell("leaf", { coordinator: "section", run: done }),
    ]);
    expect(view.reports.map((report) => report.threadId)).toEqual([id("section"), id("leaf")]);
    expect(view.newReportCount).toBe(0);
  });

  it("names the coordinator of a coordinated thread, and says when it is unavailable", () => {
    const master = shell("master");
    const child = shell("child", { coordinator: "master" });
    expect(deriveThreadCoordinationView(child, [master, child]).coordinator).toMatchObject({
      threadId: id("master"),
      title: "Thread master",
      projectId: "project-a",
    });
    expect(deriveThreadCoordinationView(child, [child]).coordinator).toMatchObject({
      threadId: id("master"),
      title: null,
      projectId: null,
      status: null,
    });
  });

  it("shows nothing for a thread with no coordination", () => {
    const plain = shell("plain");
    expect(deriveThreadCoordinationView(plain, [plain, shell("other")])).toEqual({
      coordinator: null,
      link: null,
      chain: [],
      reports: [],
      directCount: 0,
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

  it("reads a thread in the middle of a tree: its chain above and its threads below", () => {
    const top = shell("top");
    const section = shell("section", {
      coordinator: "top",
      setBy: { actor: "agent", threadId: "top" },
    });
    const leaf = shell("leaf", { coordinator: "section", projectId: "project-b" });
    const view = deriveThreadCoordinationView(section, [top, section, leaf]);
    expect(view.chain.map((link) => link.threadId)).toEqual([id("top")]);
    expect(view.coordinator?.threadId).toBe(id("top"));
    expect(view.link).toEqual({
      setBy: { actor: "agent", threadId: id("top") },
      setAt: "2026-12-01T00:00:00.000Z",
    });
    expect(view.reports.map((report) => [report.threadId, report.depth, report.projectId])).toEqual(
      [[id("leaf"), 1, "project-b"]],
    );
  });

  it("lists the third level under a top coordinator and chains two levels above a leaf", () => {
    const top = shell("top");
    const section = shell("section", { coordinator: "top" });
    const leaf = shell("leaf", { coordinator: "section" });
    const all = [top, section, leaf];
    const fromTop = deriveThreadCoordinationView(top, all);
    expect(fromTop.directCount).toBe(1);
    expect(fromTop.reports.map((report) => [report.threadId, report.depth])).toEqual([
      [id("section"), 1],
      [id("leaf"), 2],
    ]);
    const fromLeaf = deriveThreadCoordinationView(leaf, all);
    expect(fromLeaf.chain.map((link) => link.threadId)).toEqual([id("top"), id("section")]);
    expect(fromLeaf.coordinator?.threadId).toBe(id("section"));
  });

  it("stops at a cycle instead of looping", () => {
    const a = shell("a", { coordinator: "b" });
    const b = shell("b", { coordinator: "a" });
    expect(deriveThreadCoordinationView(a, [a, b]).chain.map((link) => link.threadId)).toEqual([
      id("b"),
    ]);
  });
});
