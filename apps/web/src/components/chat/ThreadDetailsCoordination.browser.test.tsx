/* oxlint-disable t3code/no-mock-soup-in-tests -- the panel reads the orchestration query atoms and sends commands that need a live environment connection; those and the entity store are the only fakes. */
import {
  CoordinationAssignmentId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CoordinationAssignment,
  OrchestrationV2CoordinationWork,
} from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  shells: [] as ReadonlyArray<{ readonly id: string; readonly [key: string]: unknown }>,
  workAtom: null as unknown,
  coordinatedAtom: null as unknown,
  titlesAtom: null as unknown,
  permissionAtom: null as unknown,
  commands: new Map<unknown, (value: unknown) => Promise<unknown>>(),
}));

vi.mock(import("~/state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      coordinationWork: (() => mocks.workAtom) as never,
      coordinatedThreads: (() => mocks.coordinatedAtom) as never,
      threadTitles: (() => mocks.titlesAtom) as never,
      assignCoordinationWork: {
        ...actual.orchestrationEnvironment.assignCoordinationWork,
        permissionAtom: () => mocks.permissionAtom,
      } as never,
    },
  };
});
vi.mock(import("~/state/use-orchestration-command"), () => ({
  useOrchestrationCommand: ((command: unknown) =>
    mocks.commands.get(command) ?? (async () => ({ _tag: "Success", value: [] }))) as never,
}));
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: ((ref: { readonly threadId: string } | null) =>
    mocks.shells.find((shell) => shell.id === ref?.threadId) ?? null) as never,
  useQuietThreadShells: (() => mocks.shells) as never,
  useProjects: (() => []) as never,
}));

import { makeThreadFixture } from "../../test-fixtures";
import { orchestrationEnvironment } from "../../state/orchestration";
import { ThreadDetailsCoordination } from "./ThreadDetailsCoordination";

const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");
const LEAD = ThreadId.make("lead");
const WORKER = ThreadId.make("worker");
const SIBLING = ThreadId.make("sibling");

function shell(
  id: ThreadId,
  title: string,
  coordinator?: ThreadId,
  setBy?: { readonly actor: "user" | "agent"; readonly threadId?: ThreadId },
) {
  return {
    ...makeThreadFixture({ environmentId, id, projectId, title }),
    ...(coordinator === undefined
      ? {}
      : {
          coordination: {
            coordinatorThreadId: coordinator,
            setAt: "2026-12-01T00:00:00.000Z",
            ...(setBy === undefined ? {} : { setBy }),
          },
        }),
  };
}

function assignment(
  overrides: Partial<OrchestrationV2CoordinationAssignment> = {},
): OrchestrationV2CoordinationAssignment {
  return {
    id: CoordinationAssignmentId.make("assignment-1"),
    coordinatorThreadId: LEAD,
    childThreadId: WORKER,
    instructions: "Do the work",
    status: "queued",
    createdBy: { actor: "user" },
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    childRunId: null,
    result: null,
    completedAt: null,
    deliveredAt: null,
    acknowledgedAt: null,
    ...overrides,
  };
}

function setup(input: {
  readonly shells: typeof mocks.shells;
  readonly canOperate?: boolean;
  readonly assignments?: ReadonlyArray<OrchestrationV2CoordinationAssignment>;
  readonly wakeOnResult?: boolean;
}) {
  const setSettings = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  const cancel = vi.fn(async () => ({ _tag: "Success", value: [] }));
  const work: OrchestrationV2CoordinationWork = {
    assignments: input.assignments ?? [],
    settings: { coordinatorThreadId: LEAD, wakeOnResult: input.wakeOnResult ?? false },
    truncated: false,
  };
  mocks.shells = input.shells;
  mocks.workAtom = Atom.make(AsyncResult.success(work));
  mocks.coordinatedAtom = Atom.make(AsyncResult.success({ threads: [], truncated: false }));
  mocks.titlesAtom = Atom.make(AsyncResult.success({}));
  mocks.permissionAtom = Atom.make(input.canOperate ?? true);
  mocks.commands = new Map<unknown, (value: unknown) => Promise<unknown>>([
    [orchestrationEnvironment.setCoordinationSettings, setSettings as never],
    [orchestrationEnvironment.cancelCoordinationWork, cancel as never],
  ]);
  return { setSettings, cancel };
}

const panel = (threadId: ThreadId) => (
  <ThreadDetailsCoordination environmentId={environmentId} threadId={threadId} />
);

describe("ThreadDetailsCoordination", () => {
  it("explains coordination and offers to put the thread under one when it has no links", async () => {
    setup({ shells: [shell(LEAD, "Lead thread")] });
    await using _screen = await render(panel(LEAD));

    await expect
      .element(page.getByText(/Coordination lets one thread keep track of others/))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Coordinate under…" })).toBeVisible();
    await expect
      .element(page.getByRole("switch", { name: /Wake this thread/ }))
      .not.toBeInTheDocument();
  });

  it("shows the coordinator and that the user linked it", async () => {
    setup({ shells: [shell(LEAD, "Lead thread"), shell(WORKER, "Worker thread", LEAD)] });
    await using _screen = await render(panel(WORKER));

    await expect.element(page.getByRole("heading", { name: "Coordinator" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /Lead thread/ })).toBeVisible();
    await expect.element(page.getByText(/^Linked by you/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Change…" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Stop coordination" })).toBeVisible();
  });

  it("names the agent thread that made a link", async () => {
    setup({
      shells: [
        shell(LEAD, "Lead thread"),
        shell(SIBLING, "Planner thread"),
        shell(WORKER, "Worker thread", LEAD, { actor: "agent", threadId: SIBLING }),
      ],
    });
    await using _screen = await render(panel(WORKER));

    await expect.element(page.getByText(/^Linked by agent Planner thread/)).toBeVisible();
  });

  it("lists the threads under a coordinator", async () => {
    setup({
      shells: [
        shell(LEAD, "Lead thread"),
        shell(WORKER, "Worker thread", LEAD),
        shell(SIBLING, "Sibling thread", LEAD),
      ],
    });
    await using _screen = await render(panel(LEAD));

    const list = page.getByRole("list", { name: "Coordinated threads" });
    await expect.element(list.getByText("Worker thread")).toBeVisible();
    await expect.element(list.getByText("Sibling thread")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Assign work…" })).toBeVisible();
  });

  it("labels the wake switch and saves it through the settings command", async () => {
    const { setSettings } = setup({
      shells: [shell(LEAD, "Lead thread"), shell(WORKER, "Worker thread", LEAD)],
    });
    await using _screen = await render(panel(LEAD));

    const wake = page.getByRole("switch", { name: /Wake this thread when a result arrives/ });
    await expect.element(wake).not.toBeChecked();
    await wake.click();

    await expect.element(wake).toBeChecked();
    expect(setSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { coordinatorThreadId: LEAD, wakeOnResult: true },
    });
  });

  it("shows the saved wake setting", async () => {
    setup({
      shells: [shell(LEAD, "Lead thread"), shell(WORKER, "Worker thread", LEAD)],
      wakeOnResult: true,
    });
    await using _screen = await render(panel(LEAD));

    await expect
      .element(page.getByRole("switch", { name: /Wake this thread when a result arrives/ }))
      .toBeChecked();
  });

  it("cancels queued work through the cancel command", async () => {
    const { cancel } = setup({
      shells: [shell(LEAD, "Lead thread"), shell(WORKER, "Worker thread", LEAD)],
      assignments: [assignment()],
    });
    await using _screen = await render(panel(LEAD));

    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    await vi.waitFor(() =>
      expect(cancel).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { assignmentIds: [CoordinationAssignmentId.make("assignment-1")] },
      }),
    );
  });

  it("hides every mutating control without permission to operate", async () => {
    setup({
      shells: [
        shell(LEAD, "Lead thread", SIBLING),
        shell(SIBLING, "Planner thread"),
        shell(WORKER, "Worker thread", LEAD),
      ],
      canOperate: false,
      assignments: [assignment()],
    });
    await using _screen = await render(panel(LEAD));

    await expect.element(page.getByRole("heading", { name: "Coordinator" })).toBeVisible();
    await expect
      .element(page.getByRole("list", { name: "Coordinated threads" }).getByText("Worker thread"))
      .toBeVisible();
    await expect.element(page.getByRole("list", { name: "Coordination work" })).toBeVisible();
    for (const name of [
      "Change…",
      "Coordinate under…",
      "Stop coordination",
      "Assign work…",
      "Cancel",
      "Send result to coordinator",
      "Mark read",
    ]) {
      await expect.element(page.getByRole("button", { name, exact: true })).not.toBeInTheDocument();
    }
    await expect
      .element(page.getByRole("switch", { name: /Wake this thread when a result arrives/ }))
      .toBeDisabled();
  });
});
