import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  COORDINATE_UNDER_RESULT_LIMIT,
  canCoordinateThread,
  coordinatedDescendantIds,
  coordinatorCandidates,
} from "./coordinateUnder.logic";

const environmentId = EnvironmentId.make("environment-local");

function shell(
  id: string,
  options: {
    project?: string;
    title?: string;
    coordinator?: string;
    archived?: boolean;
    subagent?: boolean;
    sideChat?: boolean;
    updatedAt?: string;
    environment?: string;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(options.environment ?? environmentId),
    id: ThreadId.make(id),
    projectId: ProjectId.make(options.project ?? "project-1"),
    title: options.title ?? id,
    updatedAt: options.updatedAt ?? "2026-12-01T00:00:00.000Z",
    archivedAt: options.archived ? "2026-12-02T00:00:00.000Z" : null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: options.subagent ? ("subagent" as const) : null,
      rootThreadId: ThreadId.make(id),
      ...(options.sideChat ? { sideChat: true } : {}),
    },
    coordination:
      options.coordinator === undefined
        ? null
        : { coordinatorThreadId: ThreadId.make(options.coordinator) },
  };
}

const projects = new Map([
  ["project-1", "Alpha app"],
  ["project-2", "Beta site"],
]);
const ids = (result: ReturnType<typeof coordinatorCandidates>) =>
  result.map(({ shell: entry }) => entry.id);

describe("coordinatedDescendantIds", () => {
  it("walks the whole subtree and survives a cycle in bad data", () => {
    const shells = [
      shell("a", { coordinator: "root" }),
      shell("b", { coordinator: "a" }),
      shell("root", { coordinator: "b" }),
      shell("other"),
    ];
    expect([...coordinatedDescendantIds(ThreadId.make("root"), shells)].toSorted()).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("canCoordinateThread", () => {
  it("excludes archived threads, subagents and side chats", () => {
    expect(canCoordinateThread(shell("a"))).toBe(true);
    expect(canCoordinateThread(shell("a", { archived: true }))).toBe(false);
    expect(canCoordinateThread(shell("a", { subagent: true }))).toBe(false);
    expect(canCoordinateThread(shell("a", { sideChat: true }))).toBe(false);
  });
});

describe("coordinatorCandidates", () => {
  const self = shell("self");
  const pick = (shells: ReturnType<typeof shell>[], query = "", thread = self) =>
    ids(coordinatorCandidates({ thread, shells, projectTitleById: projects, query }));

  it("offers threads from any project, newest first, with their project name", () => {
    const shells = [
      self,
      shell("old", { updatedAt: "2026-11-01T00:00:00.000Z" }),
      shell("new", { project: "project-2", updatedAt: "2026-12-05T00:00:00.000Z" }),
    ];
    const result = coordinatorCandidates({
      thread: self,
      shells,
      projectTitleById: projects,
      query: "",
    });
    expect(ids(result)).toEqual(["new", "old"]);
    expect(result[0]?.projectTitle).toBe("Beta site");
  });

  it("leaves out itself, its descendants, its coordinator, other environments and unlistable threads", () => {
    const shells = [
      self,
      shell("child", { coordinator: "self" }),
      shell("current"),
      shell("archived", { archived: true }),
      shell("sub", { subagent: true }),
      shell("side", { sideChat: true }),
      shell("remote", { environment: "environment-other" }),
      shell("ok"),
    ];
    expect(
      pick(shells, "", {
        ...self,
        coordination: { coordinatorThreadId: ThreadId.make("current") },
      }),
    ).toEqual(["ok"]);
  });

  it("leaves out coordinators that would make the tree deeper than three levels", () => {
    // top > section > lead already exists; self may go under section (3 levels) but not lead (4).
    const shells = [
      self,
      shell("top"),
      shell("section", { coordinator: "top" }),
      shell("lead", { coordinator: "section" }),
    ];
    expect(pick(shells).toSorted()).toEqual(["section", "top"]);
    // A thread with its own child can only go under a top-level coordinator.
    const parent = shell("parent");
    const kid = shell("kid", { coordinator: "parent" });
    expect(pick([...shells, parent, kid], "", parent).toSorted()).toEqual(["self", "top"]);
    // A thread with two levels below it cannot go under anything.
    const leaf = shell("leaf", { coordinator: "kid" });
    expect(pick([...shells, parent, kid, leaf], "", parent)).toEqual([]);
  });

  it("matches the title or the project name, ignoring case and padding", () => {
    const shells = [
      shell("one", { title: "Fix Login" }),
      shell("two", { title: "Docs", project: "project-2" }),
    ];
    expect(pick(shells, "  login ")).toEqual(["one"]);
    expect(pick(shells, "BETA")).toEqual(["two"]);
    expect(pick(shells, "zzz")).toEqual([]);
  });

  it("caps the list", () => {
    const shells = Array.from({ length: COORDINATE_UNDER_RESULT_LIMIT + 10 }, (_, index) =>
      shell(`t${index}`),
    );
    expect(pick(shells)).toHaveLength(COORDINATE_UNDER_RESULT_LIMIT);
  });
});
