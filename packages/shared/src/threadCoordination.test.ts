import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2AppThread,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadCoordinationJson,
  OrchestrationV2ThreadShellJson,
  THREAD_COORDINATION_MAX_CHANGES,
  type OrchestrationV2ThreadCoordinationChange,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  describeThreadCoordinationProblem,
  invertThreadCoordinationChanges,
  planThreadCoordination,
  threadCoordinationThreadIds,
} from "./threadCoordination.ts";

const now = DateTime.makeUnsafe("2026-12-15T12:00:00.000Z");
const earlier = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const project = ProjectId.make("project-a");
const id = (value: string) => ThreadId.make(value);
const AppThreadJsonString = Schema.fromJsonString(OrchestrationV2AppThreadJson);
const decodeAppThreadJsonString = Schema.decodeSync(AppThreadJsonString);
const encodeAppThreadJsonString = Schema.encodeSync(AppThreadJsonString);
const encodeCoordinationJson = Schema.encodeSync(OrchestrationV2ThreadCoordinationJson);

type Fixture = {
  readonly lineage?: Partial<OrchestrationV2AppThread["lineage"]>;
  readonly projectId?: ProjectId;
  readonly archived?: boolean;
  readonly deleted?: boolean;
  readonly coordinator?: string;
};

function threads(fixtures: Record<string, Fixture>) {
  return new Map(
    Object.entries(fixtures).map(([key, fixture]) => [
      id(key),
      {
        id: id(key),
        projectId: fixture.projectId ?? project,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: id(key),
          ...fixture.lineage,
        },
        archivedAt: fixture.archived ? earlier : null,
        deletedAt: fixture.deleted ? earlier : null,
        coordination:
          fixture.coordinator === undefined
            ? null
            : { coordinatorThreadId: id(fixture.coordinator), setAt: earlier },
      },
    ]),
  );
}

const change = (
  threadId: string,
  coordinator: string | null,
  expected: string | null = null,
): OrchestrationV2ThreadCoordinationChange => ({
  threadId: id(threadId),
  coordinatorThreadId: coordinator === null ? null : id(coordinator),
  expectedCoordinatorThreadId: expected === null ? null : id(expected),
});

function childrenFrom(map: ReturnType<typeof threads>) {
  const children = new Map<ThreadId, ThreadId[]>();
  for (const thread of map.values()) {
    const coordinator = thread.coordination?.coordinatorThreadId;
    if (coordinator === undefined || thread.deletedAt !== null) continue;
    children.set(coordinator, [...(children.get(coordinator) ?? []), thread.id]);
  }
  return children;
}

function plan(
  fixtures: Record<string, Fixture>,
  changes: OrchestrationV2ThreadCoordinationChange[],
) {
  const map = threads(fixtures);
  return planThreadCoordination({ changes, threads: map, childrenOf: childrenFrom(map), now });
}

describe("planThreadCoordination", () => {
  it("puts threads under a coordinator", () => {
    const result = plan({ master: {}, a: {}, b: {} }, [
      change("a", "master"),
      change("b", "master"),
    ]);
    expect(result).toEqual({
      ok: true,
      updates: [
        { threadId: id("a"), coordination: { coordinatorThreadId: id("master"), setAt: now } },
        { threadId: id("b"), coordination: { coordinatorThreadId: id("master"), setAt: now } },
      ],
    });
  });

  it("refuses the whole change and reports every problem at once", () => {
    const result = plan(
      {
        master: {},
        other: { projectId: ProjectId.make("project-b") },
        archivedMaster: { archived: true },
        coordinated: { coordinator: "master" },
        sub: { lineage: { relationshipToParent: "subagent", parentThreadId: id("master") } },
        side: { lineage: { sideChat: true } },
        a: {},
        b: { coordinator: "master" },
      },
      [
        change("a", "master"),
        change("a", "master"),
        change("b", null, null),
        change("sub", "master"),
        change("side", "master"),
        change("coordinated", "archivedMaster", "master"),
        change("ghost", "master"),
      ],
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((problem) => problem.kind).toSorted()).toEqual(
      [
        "changed",
        "coordinatorArchived",
        "duplicate",
        "missing",
        "notCoordinatable",
        "notCoordinatable",
      ].toSorted(),
    );
    for (const problem of result.problems) {
      expect(describeThreadCoordinationProblem(problem).length).toBeGreaterThan(0);
    }
  });

  it("refuses a thread coordinating itself", () => {
    const result = plan({ a: {} }, [change("a", "a")]);
    expect(result.ok ? [] : result.problems.map((problem) => problem.kind)).toEqual(["self"]);
  });

  it("allows an overall coordinator over section coordinators that keep their threads", () => {
    // overall > section > a is three levels, the most allowed.
    const sectionUnderOverall = plan({ overall: {}, section: {}, a: { coordinator: "section" } }, [
      change("section", "overall"),
    ]);
    expect(sectionUnderOverall.ok).toBe(true);
    const childOfSection = plan({ overall: {}, section: { coordinator: "overall" }, a: {} }, [
      change("a", "section"),
    ]);
    expect(childOfSection.ok).toBe(true);
  });

  it("refuses a fourth level, from above or below", () => {
    const below = plan(
      { top: {}, section: { coordinator: "top" }, lead: { coordinator: "section" }, a: {} },
      [change("a", "lead")],
    );
    expect(below.ok ? [] : below.problems).toEqual([
      { kind: "tooDeep", threadId: id("a"), coordinatorThreadId: id("lead"), levels: 4 },
    ]);
    // A thread that coordinates two levels cannot go under anything.
    const above = plan(
      { top: {}, section: {}, lead: { coordinator: "section" }, a: { coordinator: "lead" } },
      [change("section", "top")],
    );
    expect(above.ok ? [] : above.problems.map((problem) => problem.kind)).toEqual(["tooDeep"]);
  });

  it("refuses a cycle, including one closed inside a single change", () => {
    const direct = plan({ a: {}, b: { coordinator: "a" } }, [change("a", "b")]);
    expect(direct.ok ? [] : direct.problems.map((problem) => problem.kind)).toEqual(["cycle"]);
    const inOneChange = plan({ a: {}, b: {} }, [change("a", "b"), change("b", "a")]);
    expect(inOneChange.ok ? [] : inOneChange.problems.map((problem) => problem.kind)).toEqual([
      "cycle",
      "cycle",
    ]);
  });

  it("links across projects, since a link grants no access", () => {
    expect(
      plan({ overall: { projectId: ProjectId.make("project-b") }, section: {} }, [
        change("section", "overall"),
      ]).ok,
    ).toBe(true);
  });

  it("records who made each new link", () => {
    const result = planThreadCoordination({
      changes: [change("a", "master")],
      threads: threads({ master: {}, a: {} }),
      childrenOf: new Map(),
      now,
      setBy: { actor: "agent", threadId: id("master") },
    });
    expect(result.ok ? result.updates : []).toEqual([
      {
        threadId: id("a"),
        coordination: {
          coordinatorThreadId: id("master"),
          setAt: now,
          setBy: { actor: "agent", threadId: id("master") },
        },
      },
    ]);
  });

  it("treats a change that already holds as a no-op", () => {
    expect(
      plan({ master: {}, a: { coordinator: "master" } }, [change("a", "master", "master")]),
    ).toEqual({ ok: true, updates: [] });
  });

  it("takes threads out of a deleted coordinator but refuses to add any", () => {
    const fixtures = { gone: { deleted: true }, a: { coordinator: "gone" }, b: {} };
    expect(plan(fixtures, [change("a", null, "gone")]).ok).toBe(true);
    const adding = plan(fixtures, [change("b", "gone")]);
    expect(adding.ok ? [] : adding.problems.map((problem) => problem.kind)).toEqual([
      "coordinatorMissing",
    ]);
  });

  it("caps how many threads one change touches", () => {
    const fixtures: Record<string, Fixture> = { master: {} };
    const changes = Array.from({ length: THREAD_COORDINATION_MAX_CHANGES + 1 }, (_, index) => {
      fixtures[`t${index}`] = {};
      return change(`t${index}`, "master");
    });
    const result = plan(fixtures, changes);
    expect(result.ok ? [] : result.problems.map((problem) => problem.kind)).toEqual(["tooMany"]);
  });

  it("restores every thread when its undo is applied", () => {
    const before = threads({ master: {}, old: {}, a: { coordinator: "old" }, b: {} });
    const changes = [change("a", "master", "old"), change("b", "master")];
    const applied = planThreadCoordination({
      changes,
      threads: before,
      childrenOf: childrenFrom(before),
      now,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const undo = invertThreadCoordinationChanges(changes);
    expect(undo).toEqual([change("a", "old", "master"), change("b", null, "master")]);
    const after = new Map(before);
    for (const update of applied.updates) {
      after.set(update.threadId, {
        ...after.get(update.threadId)!,
        coordination: update.coordination,
      });
    }
    const undone = planThreadCoordination({
      changes: undo,
      threads: after,
      childrenOf: childrenFrom(after),
      now,
    });
    expect(
      undone.ok && undone.updates.map((update) => update.coordination?.coordinatorThreadId ?? null),
    ).toEqual([id("old"), null]);
  });

  it("refuses a change whose ordering thread is not one it changes", () => {
    const map = threads({ master: {}, a: {} });
    const result = planThreadCoordination({
      changes: [change("a", "master")],
      anchorThreadId: id("master"),
      threads: map,
      childrenOf: childrenFrom(map),
      now,
    });
    expect(result.ok ? [] : result.problems.map((problem) => problem.kind)).toEqual([
      "anchorNotChanged",
    ]);
  });

  it("trusts the durable record over a row an older build rewrote", () => {
    // The row lost the field; the record still says the thread is under master.
    const map = threads({ master: {}, a: {} });
    const recordedSetAt = DateTime.makeUnsafe("2026-12-02T00:00:00.000Z");
    const recorded = new Map([
      [id("a"), { coordinatorThreadId: id("master"), setAt: recordedSetAt }],
    ]);
    const stale = planThreadCoordination({
      changes: [change("a", null, null)],
      threads: map,
      childrenOf: new Map([[id("master"), [id("a")]]]),
      recorded,
      now,
    });
    expect(stale.ok ? [] : stale.problems.map((problem) => problem.kind)).toEqual(["changed"]);
    // Restating the recorded link rewrites the row from the record, keeping when it was set.
    const resync = planThreadCoordination({
      changes: [change("a", "master", "master")],
      threads: map,
      childrenOf: new Map([[id("master"), [id("a")]]]),
      recorded,
      now,
    });
    expect(resync).toEqual({
      ok: true,
      updates: [
        {
          threadId: id("a"),
          coordination: { coordinatorThreadId: id("master"), setAt: recordedSetAt },
        },
      ],
    });
    expect(invertThreadCoordinationChanges([change("a", "master", "master")])).toEqual([]);
    // An explicit unlink in the record wins over a row that still names a coordinator.
    const unlinked = planThreadCoordination({
      changes: [change("a", "master", null)],
      threads: threads({ master: {}, a: { coordinator: "master" } }),
      childrenOf: new Map(),
      recorded: new Map([[id("a"), null]]),
      now,
    });
    expect(unlinked.ok).toBe(true);
  });

  it("refuses a side chat even as the command's ordering thread", () => {
    const map = threads({
      master: {},
      side: { lineage: { sideChat: true, parentThreadId: id("master") } },
    });
    const result = planThreadCoordination({
      changes: [change("side", "master")],
      anchorThreadId: id("side"),
      threads: map,
      childrenOf: childrenFrom(map),
      now,
    });
    expect(result.ok ? [] : result.problems.map((problem) => problem.kind)).toEqual([
      "notCoordinatable",
    ]);
  });

  it("counts levels created inside one change", () => {
    expect(plan({ a: {}, b: {}, c: {} }, [change("a", "b"), change("b", "c")]).ok).toBe(true);
    const four = plan({ a: {}, b: {}, c: {}, d: {} }, [
      change("a", "b"),
      change("b", "c"),
      change("c", "d"),
    ]);
    expect(four.ok ? [] : four.problems.map((problem) => problem.kind)).toContain("tooDeep");
  });

  it("allows swapping a coordinator and its only thread in one change", () => {
    expect(
      plan({ master: {}, a: { coordinator: "master" } }, [
        change("a", null, "master"),
        change("master", "a"),
      ]).ok,
    ).toBe(true);
  });

  it("accepts exactly the most threads one change may touch", () => {
    const fixtures: Record<string, Fixture> = { master: {} };
    const changes = Array.from({ length: THREAD_COORDINATION_MAX_CHANGES }, (_, index) => {
      fixtures[`t${index}`] = {};
      return change(`t${index}`, "master");
    });
    expect(plan(fixtures, changes).ok).toBe(true);
  });

  it("names every thread a change reads, once and in order for locking", () => {
    expect(
      threadCoordinationThreadIds([change("b", "m"), change("a", "m"), change("c", null)]),
    ).toEqual([id("a"), id("b"), id("c"), id("m")]);
  });
});

describe("thread coordination wire compatibility", () => {
  const encoded = {
    id: "thread-1",
    projectId: "project-a",
    title: "Child",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
    forkedFrom: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    coordination: { coordinatorThreadId: "master", setAt: "2026-12-15T12:00:00.000Z" },
  };

  it("round-trips coordination on threads, and decodes threads without it", () => {
    const decode = Schema.decodeUnknownSync(OrchestrationV2AppThreadJson);
    expect(decode(encoded).coordination?.coordinatorThreadId).toBe("master");
    const { coordination: _coordination, ...withoutCoordination } = encoded;
    expect(decode(withoutCoordination).coordination).toBeUndefined();
  });

  it("stores and sends the link's date as an ISO string", () => {
    const stored = decodeAppThreadJsonString(JSON.stringify(encoded));
    expect(DateTime.formatIso(stored.coordination!.setAt)).toBe("2026-12-15T12:00:00.000Z");
    const written = JSON.parse(encodeAppThreadJsonString(stored));
    expect(written.coordination).toEqual({
      coordinatorThreadId: "master",
      setAt: "2026-12-15T12:00:00.000Z",
    });
    // The wire summary uses the same JSON form.
    expect(Object.keys(OrchestrationV2ThreadShellJson.fields)).toContain("coordination");
    expect(
      encodeCoordinationJson({
        coordinatorThreadId: id("master"),
        setAt: DateTime.makeUnsafe("2026-12-15T12:00:00.000Z"),
      }),
    ).toEqual({ coordinatorThreadId: "master", setAt: "2026-12-15T12:00:00.000Z" });
  });

  it("lets a build without the field decode these threads, dropping the field", () => {
    const olderThread = OrchestrationV2AppThreadJson.mapFields(
      ({ coordination: _coordination, ...fields }) => fields,
    );
    const decoded = Schema.decodeUnknownSync(olderThread)(encoded);
    expect("coordination" in decoded).toBe(false);
  });
});
