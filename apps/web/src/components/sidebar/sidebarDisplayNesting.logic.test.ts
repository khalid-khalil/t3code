import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  nestSidebarThreads,
  sidebarOrderKeys,
  sidebarShowUnderCandidates,
  type SidebarDisplayParents,
} from "./sidebarDisplayNesting.logic";

const environmentId = EnvironmentId.make("environment-local");

function thread(
  id: string,
  options: {
    coordinator?: string;
    delegatedFrom?: string;
    project?: string;
    group?: boolean;
    updatedAt?: string;
  } = {},
) {
  return {
    environmentId,
    id: ThreadId.make(id),
    title: id,
    projectId: ProjectId.make(options.project ?? "project-1"),
    updatedAt: options.updatedAt ?? "2026-12-01T00:00:00.000Z",
    ...(options.group ? { group: { id: "g", name: "G" } } : {}),
    delegatedFrom:
      options.delegatedFrom === undefined
        ? null
        : { environmentId, threadId: ThreadId.make(options.delegatedFrom), title: "parent" },
    coordination:
      options.coordinator === undefined
        ? null
        : {
            coordinatorThreadId: ThreadId.make(options.coordinator),
            setAt: "2026-12-01T00:00:00.000Z",
          },
  };
}

const key = (id: string) => `${environmentId}:${id}`;

function nest(threads: ReturnType<typeof thread>[], displayParents: SidebarDisplayParents = {}) {
  const result = nestSidebarThreads(threads, displayParents);
  // Every row is listed exactly once, however the links point.
  expect(result.threads).toHaveLength(threads.length);
  expect(new Set(result.threads)).toEqual(new Set(threads));
  return {
    order: result.threads.map((entry) => entry.id as string),
    nested: [...result.parentByKey.keys()].toSorted(),
  };
}

describe("nestSidebarThreads", () => {
  it("lists children under their coordinator in their existing order", () => {
    expect(
      nest([
        thread("child-b", { coordinator: "parent" }),
        thread("other"),
        thread("parent"),
        thread("child-a", { coordinator: "parent" }),
      ]),
    ).toEqual({
      order: ["other", "parent", "child-b", "child-a"],
      nested: [key("child-a"), key("child-b")],
    });
  });

  it("prefers this device's choice over the coordinator", () => {
    expect(
      nest([thread("a"), thread("b"), thread("child", { coordinator: "a" })], {
        [key("child")]: key("b"),
      }),
    ).toEqual({ order: ["a", "b", "child"], nested: [key("child")] });
    expect(
      nest([thread("a"), thread("child"), thread("b")], { [key("child")]: key("b") }).order,
    ).toEqual(["a", "b", "child"]);
  });

  it("keeps a thread at top level when this device says so", () => {
    expect(
      nest([thread("parent"), thread("x"), thread("child", { coordinator: "parent" })], {
        [key("child")]: null,
      }),
    ).toEqual({ order: ["parent", "x", "child"], nested: [] });
  });

  it("leaves rows in place for stale choices and parents outside the list", () => {
    const threads = [
      thread("a", { coordinator: "archived" }),
      thread("b", { coordinator: "other-project", project: "project-1" }),
      thread("other-project", { project: "project-2" }),
      thread("c"),
    ];
    expect(nest(threads, { [key("c")]: key("missing"), [key("gone")]: key("a") })).toEqual({
      order: ["a", "b", "other-project", "c"],
      nested: [],
    });
  });

  it("ignores self-links and cycles, within and across sources", () => {
    expect(nest([thread("a", { coordinator: "a" })]).nested).toEqual([]);
    expect(nest([thread("a")], { [key("a")]: key("a") }).nested).toEqual([]);
    expect(nest([thread("a", { coordinator: "b" }), thread("b", { coordinator: "a" })])).toEqual({
      order: ["a", "b"],
      nested: [],
    });
    expect(
      nest([thread("a"), thread("b", { coordinator: "a" })], { [key("a")]: key("b") }),
    ).toEqual({ order: ["a", "b"], nested: [] });
    expect(
      nest([thread("a", { coordinator: "c" }), thread("b"), thread("c")], {
        [key("b")]: key("a"),
        [key("c")]: key("b"),
      }),
    ).toEqual({ order: ["a", "b", "c"], nested: [] });
  });

  it("nests one level deep: a parent with a parent keeps its children in place", () => {
    expect(
      nest([
        thread("grandchild", { coordinator: "child" }),
        thread("root"),
        thread("child", { coordinator: "root" }),
        thread("sibling", { coordinator: "root" }),
      ]),
    ).toEqual({
      order: ["grandchild", "root", "child", "sibling"],
      nested: [key("child"), key("sibling")],
    });
  });

  it("returns the same list when nothing nests", () => {
    const threads = [thread("a"), thread("b")];
    expect(nestSidebarThreads(threads, {}).threads).toBe(threads);
  });
});

describe("nestSidebarThreads sources", () => {
  it("nests a delegated thread under the thread it was delegated from", () => {
    expect(
      nest([thread("parent"), thread("x"), thread("task", { delegatedFrom: "parent" })]),
    ).toEqual({ order: ["parent", "task", "x"], nested: [key("task")] });
  });

  it("falls back from a stale choice to lineage, then to the coordinator", () => {
    const stale = { [key("child")]: key("gone") };
    expect(
      nest(
        [
          thread("coordinator"),
          thread("delegator"),
          thread("child", { delegatedFrom: "delegator", coordinator: "coordinator" }),
        ],
        stale,
      ).order,
    ).toEqual(["coordinator", "delegator", "child"]);
    expect(
      nest(
        [
          thread("coordinator"),
          thread("other"),
          thread("child", { delegatedFrom: "archived", coordinator: "coordinator" }),
        ],
        stale,
      ).order,
    ).toEqual(["coordinator", "child", "other"]);
  });

  it("lets an explicit top-level choice beat lineage", () => {
    expect(
      nest([thread("parent"), thread("x"), thread("task", { delegatedFrom: "parent" })], {
        [key("task")]: null,
      }).nested,
    ).toEqual([]);
  });
});

describe("nestSidebarThreads environment", () => {
  it("never nests under a thread with the same id in another environment", () => {
    const remote = { ...thread("parent"), environmentId: EnvironmentId.make("environment-remote") };
    const result = nestSidebarThreads(
      [remote, thread("x"), thread("child", { coordinator: "parent" })],
      {},
    );
    expect(result.parentByKey.size).toBe(0);
    expect(result.withParentKeys.size).toBe(0);
  });
});

describe("sidebarOrderKeys", () => {
  it("leaves nested rows out of the order, except the one kept", () => {
    const threads = [thread("p"), thread("c"), thread("b")];
    const parents = new Map([[key("c"), key("p")]]);
    expect(sidebarOrderKeys(threads, parents)).toEqual([key("p"), key("b")]);
    expect(sidebarOrderKeys(threads, parents, key("c"))).toEqual([key("p"), key("c"), key("b")]);
  });
});

describe("sidebarShowUnderCandidates", () => {
  it("offers other parents in the same project, newest first, without self or own children", () => {
    const threads = [
      thread("self", { updatedAt: "2026-12-01T00:00:05.000Z" }),
      thread("own-child", { coordinator: "self", updatedAt: "2026-12-01T00:00:09.000Z" }),
      thread("old", { updatedAt: "2026-12-01T00:00:01.000Z" }),
      thread("new", { updatedAt: "2026-12-01T00:00:08.000Z" }),
      thread("elsewhere", { project: "project-2", updatedAt: "2026-12-01T00:00:07.000Z" }),
      thread("grouped", { group: true, updatedAt: "2026-12-01T00:00:06.000Z" }),
    ];
    const ids = (limit?: number) =>
      sidebarShowUnderCandidates({
        threads,
        threadKey: key("self"),
        displayParents: {},
        ...(limit === undefined ? {} : { limit }),
      }).map((entry) => entry.id as string);
    expect(ids()).toEqual(["new", "old"]);
    expect(ids(1)).toEqual(["new"]);
  });

  it("leaves out rows that cannot take children: held top level by the cap or by a cycle", () => {
    const threads = [
      thread("self"),
      thread("root"),
      thread("mid", { coordinator: "root" }),
      thread("capped", { coordinator: "mid" }),
      thread("loop-a", { coordinator: "loop-b" }),
      thread("loop-b", { coordinator: "loop-a" }),
    ];
    expect(
      sidebarShowUnderCandidates({ threads, threadKey: key("self"), displayParents: {} }).map(
        (entry) => entry.id as string,
      ),
    ).toEqual(["root"]);
  });

  it("caps the list at 15", () => {
    const threads = [
      thread("self"),
      ...Array.from({ length: 20 }, (_, index) => thread(`t${index}`)),
    ];
    expect(
      sidebarShowUnderCandidates({ threads, threadKey: key("self"), displayParents: {} }),
    ).toHaveLength(15);
  });
});
