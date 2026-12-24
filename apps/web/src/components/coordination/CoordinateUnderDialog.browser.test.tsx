/* oxlint-disable t3code/no-mock-soup-in-tests -- the dialog is wired to the orchestration command hook and the entity store, which need a live environment connection; those two are the only fakes. */
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  apply: vi.fn(),
  shells: [] as ReadonlyArray<{ readonly id: string; readonly [key: string]: unknown }>,
  projects: [] as ReadonlyArray<unknown>,
}));

vi.mock(import("~/state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => mocks.apply) as never,
}));
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: ((ref: { readonly threadId: string } | null) =>
    mocks.shells.find((shell) => shell.id === ref?.threadId) ?? null) as never,
  useQuietThreadShells: (() => mocks.shells) as never,
  readQuietThreadShells: (() => mocks.shells) as never,
  useProjects: (() => mocks.projects) as never,
}));

import { CoordinateUnderDialogHost } from "./CoordinateUnderDialog";
import { openCoordinateUnderDialog, useCoordinateUnderRequest } from "./coordinationActions";

const environmentId = EnvironmentId.make("environment");
const SUBJECT = ThreadId.make("subject");
const CURRENT = ThreadId.make("current-lead");
const ALPHA = ThreadId.make("alpha-lead");
const BETA = ThreadId.make("beta-lead");

function shell(
  id: string,
  options: {
    readonly title?: string;
    readonly project?: string;
    readonly coordinator?: string;
    readonly archived?: boolean;
    readonly subagent?: boolean;
    readonly updatedAt?: string;
    readonly environment?: string;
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
    },
    coordination:
      options.coordinator === undefined
        ? null
        : { coordinatorThreadId: ThreadId.make(options.coordinator) },
  };
}

function setup() {
  mocks.apply.mockReset();
  mocks.apply.mockResolvedValue({ _tag: "Success", value: undefined });
  useCoordinateUnderRequest.setState({ request: null });
  mocks.projects = [
    { environmentId, id: ProjectId.make("project-1"), title: "Alpha app" },
    { environmentId, id: ProjectId.make("project-2"), title: "Beta site" },
  ];
  mocks.shells = [
    shell("subject", { title: "Subject thread", coordinator: "current-lead" }),
    shell("current-lead", { title: "Current lead", updatedAt: "2026-12-01T09:00:00.000Z" }),
    shell("alpha-lead", { title: "Alpha lead", updatedAt: "2026-12-01T08:00:00.000Z" }),
    shell("beta-lead", {
      title: "Beta planning",
      project: "project-2",
      updatedAt: "2026-12-01T07:00:00.000Z",
    }),
    shell("below-subject", { title: "Below subject", coordinator: "subject" }),
    shell("top", { title: "Top coordinator", updatedAt: "2026-12-01T06:00:00.000Z" }),
    shell("mid", { title: "Mid coordinator", coordinator: "top" }),
    shell("deep-leaf", { title: "Deep leaf", coordinator: "mid" }),
    shell("archived-lead", { title: "Archived lead", archived: true }),
    shell("subagent-lead", { title: "Subagent lead", subagent: true }),
    shell("elsewhere", { title: "Elsewhere lead", environment: "another-environment" }),
  ];
}

async function open() {
  const screen = await render(<CoordinateUnderDialogHost />);
  await act(() => openCoordinateUnderDialog({ environmentId, threadId: SUBJECT }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  return screen;
}

const optionTitles = () =>
  [...document.querySelectorAll("[role=option]")].map(
    (option) => option.querySelector("span > span")?.textContent,
  );
const search = () => page.getByRole("combobox", { name: "Search threads" });
const confirm = () => page.getByRole("button", { name: "Coordinate", exact: true });

describe("CoordinateUnderDialog", () => {
  it("lists eligible coordinators with their project names, newest first", async () => {
    setup();
    await using _screen = await open();

    await expect.element(page.getByRole("option", { name: /Alpha lead/ })).toBeVisible();
    expect(optionTitles()).toEqual(["Alpha lead", "Beta planning", "Top coordinator"]);
    await expect.element(page.getByRole("option", { name: /Alpha lead.*Alpha app/ })).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Beta planning.*Beta site/ }))
      .toBeVisible();
  });

  it("says no threads match only when a search finds nothing", async () => {
    setup();
    await using _screen = await open();

    await search().fill("zzz");

    await expect.element(page.getByText("No threads match.")).toBeVisible();
    await expect.element(page.getByText("No thread can lead this one.")).not.toBeInTheDocument();
  });

  it("says no thread can lead this one when nothing qualifies and there is no search", async () => {
    setup();
    mocks.shells = [shell("subject", { title: "Subject thread" })];
    await using _screen = await open();

    await expect.element(page.getByText("No thread can lead this one.")).toBeVisible();
    await expect.element(page.getByText("No threads match.")).not.toBeInTheDocument();
    await expect.element(confirm()).toBeDisabled();
  });

  it("picks with the arrow keys and Enter, then Enter again confirms", async () => {
    setup();
    await using _screen = await open();
    await expect.element(confirm()).toBeDisabled();

    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect
      .element(search())
      .toHaveAttribute("aria-activedescendant", expect.stringContaining(BETA));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("option", { name: /Beta planning/ }))
      .toHaveAttribute("aria-selected", "true");
    await expect.element(confirm()).toBeEnabled();
    expect(mocks.apply).not.toHaveBeenCalled();

    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.apply).toHaveBeenCalledOnce();
  });

  it("confirms with the coordinator the thread is under now as what it expects", async () => {
    setup();
    await using _screen = await open();

    await page.getByRole("option", { name: /Alpha lead/ }).click();
    await confirm().click();

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.apply).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        threadId: SUBJECT,
        changes: [
          { threadId: SUBJECT, coordinatorThreadId: ALPHA, expectedCoordinatorThreadId: CURRENT },
        ],
      },
    });
  });

  it("expects no coordinator for a thread that is not under one", async () => {
    setup();
    mocks.shells = mocks.shells.map((entry) =>
      entry.id === SUBJECT ? shell("subject", { title: "Subject thread" }) : entry,
    );
    await using _screen = await open();

    await page.getByRole("option", { name: /Alpha lead/ }).click();
    await confirm().click();

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.apply.mock.calls[0]?.[0].input.changes[0]).toEqual({
      threadId: SUBJECT,
      coordinatorThreadId: ALPHA,
      expectedCoordinatorThreadId: null,
    });
  });

  it("shows a refusal inline with thread titles and stays open", async () => {
    setup();
    mocks.apply.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(new Error(`Thread ${ALPHA} is already coordinated under ${CURRENT}.`)),
      ),
    );
    await using _screen = await open();

    await page.getByRole("option", { name: /Alpha lead/ }).click();
    await confirm().click();

    const alert = page.getByRole("alert");
    await expect
      .element(alert)
      .toHaveTextContent('Thread "Alpha lead" is already coordinated under "Current lead".');
    expect(alert.element().textContent).not.toContain(ALPHA);
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Alpha lead/ }))
      .toHaveAttribute("aria-selected", "true");
  });
});
