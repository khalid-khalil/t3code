/* oxlint-disable t3code/no-mock-soup-in-tests -- the dialog is wired to the orchestration command hook, which needs a live environment connection; the hook is the only fake. */
import { CoordinationAssignmentId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2CoordinationWorkError,
  type OrchestrationV2CoordinationAssignment,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../../test/render";

const mocks = vi.hoisted(() => ({
  assign: vi.fn(),
  shells: [] as ReadonlyArray<{ readonly id: string; readonly title: string }>,
}));

vi.mock(import("~/state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => mocks.assign) as never,
}));
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShells: (() => mocks.shells) as never,
}));

import { AssignWorkDialog, type AssignableThread } from "./AssignWorkDialog";

const environmentId = EnvironmentId.make("environment");
const COORDINATOR = ThreadId.make("coordinator-id");
const WORKER = ThreadId.make("worker-id");
const OTHER = ThreadId.make("other-id");
const THREADS: ReadonlyArray<AssignableThread> = [
  { id: WORKER, title: "Worker thread" },
  { id: OTHER, title: "Other thread" },
];

function assignment(
  overrides: Partial<OrchestrationV2CoordinationAssignment> = {},
): OrchestrationV2CoordinationAssignment {
  return {
    id: CoordinationAssignmentId.make("assignment-1"),
    coordinatorThreadId: COORDINATOR,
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

function setup(shells: typeof mocks.shells = []) {
  mocks.assign.mockReset();
  mocks.shells = shells;
}

const success = (value: OrchestrationV2CoordinationAssignment) => ({ _tag: "Success", value });
const refusal = (reason: "notCoordinated" | "conflict", message: string) =>
  AsyncResult.failure(Cause.fail(new OrchestrationV2CoordinationWorkError({ reason, message })));

function dialog(
  overrides: {
    readonly threads?: ReadonlyArray<AssignableThread>;
    readonly initialThreadId?: ThreadId | null;
    readonly onClose?: () => void;
    readonly onAssigned?: () => void;
  } = {},
) {
  const onClose = overrides.onClose ?? vi.fn();
  const onAssigned = overrides.onAssigned ?? vi.fn();
  return {
    onClose,
    onAssigned,
    ui: (
      <AssignWorkDialog
        environmentId={environmentId}
        coordinatorThreadId={COORDINATOR}
        coordinatorTitle="Lead thread"
        threads={overrides.threads ?? THREADS}
        initialThreadId={
          overrides.initialThreadId === undefined ? WORKER : overrides.initialThreadId
        }
        onClose={onClose}
        onAssigned={onAssigned}
      />
    ),
  };
}

const instructionsBox = () => page.getByRole("textbox", { name: "Instructions" });
const sendButton = () => page.getByRole("button", { name: "Send", exact: true });

describe("AssignWorkDialog", () => {
  it("keeps Send disabled until there are instructions", async () => {
    setup();
    const { ui } = dialog();
    await using _screen = await render(ui);

    await expect.element(page.getByText("Sending to Worker thread")).toBeVisible();
    await expect.element(sendButton()).toBeDisabled();
    await instructionsBox().fill("   ");
    await expect.element(sendButton()).toBeDisabled();
    await instructionsBox().fill("Look into the flaky test");
    await expect.element(sendButton()).toBeEnabled();
  });

  it("sends trimmed instructions to the chosen thread, then reports and closes", async () => {
    setup();
    mocks.assign.mockResolvedValue(success(assignment()));
    const { ui, onAssigned, onClose } = dialog();
    await using _screen = await render(ui);

    await instructionsBox().fill("  Look into the flaky test  ");
    await sendButton().click();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onAssigned).toHaveBeenCalledOnce();
    expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        assignmentId: expect.any(String),
        coordinatorThreadId: COORDINATOR,
        childThreadId: WORKER,
        instructions: "Look into the flaky test",
      },
    });
  });

  it("shows the server's refusal with thread titles instead of ids, and stays open", async () => {
    setup([{ id: WORKER, title: "Worker thread" }]);
    mocks.assign.mockResolvedValue(
      refusal("conflict", `Thread ${WORKER} cannot take work right now.`),
    );
    const { ui, onAssigned, onClose } = dialog();
    await using _screen = await render(ui);

    await instructionsBox().fill("Look into the flaky test");
    await sendButton().click();

    const alert = page.getByRole("alert");
    await expect
      .element(alert)
      .toHaveTextContent('Thread "Worker thread" cannot take work right now.');
    expect(alert.element().textContent).not.toContain(WORKER);
    expect(onClose).not.toHaveBeenCalled();
    expect(onAssigned).not.toHaveBeenCalled();
    await expect.element(instructionsBox()).toHaveValue("Look into the flaky test");
  });

  it("explains a refused link with its own sentence", async () => {
    setup();
    mocks.assign.mockResolvedValue(refusal("notCoordinated", "raw server text"));
    const { ui } = dialog();
    await using _screen = await render(ui);

    await instructionsBox().fill("Look into the flaky test");
    await sendButton().click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "That thread is no longer directly under this coordinator. Refresh and try again.",
      );
  });

  it("keeps the dialog open and shows the reason when the thread refused the work", async () => {
    setup([{ id: WORKER, title: "Worker thread" }]);
    mocks.assign.mockResolvedValue(
      success(
        assignment({
          status: "failed",
          result: { text: `${WORKER} has no provider configured.`, truncated: false },
        }),
      ),
    );
    const { ui, onAssigned, onClose } = dialog();
    await using _screen = await render(ui);

    await instructionsBox().fill("Look into the flaky test");
    await sendButton().click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent('"Worker thread" has no provider configured.');
    expect(onAssigned).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    await expect.element(page.getByRole("dialog")).toBeVisible();
  });

  it("falls back to a generic reason when a failed assignment has no result text", async () => {
    setup();
    mocks.assign.mockResolvedValue(success(assignment({ status: "failed", result: null })));
    const { ui } = dialog();
    await using _screen = await render(ui);

    await instructionsBox().fill("Look into the flaky test");
    await sendButton().click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("The thread refused the work. Check its settings and try again.");
  });

  it("reuses the assignment id when the same request is retried and changes it when edited", async () => {
    setup();
    mocks.assign.mockResolvedValue(refusal("conflict", "Try again later."));
    const { ui } = dialog();
    await using _screen = await render(ui);

    await instructionsBox().fill("Look into the flaky test");
    await sendButton().click();
    await expect.element(page.getByRole("alert")).toBeVisible();
    await sendButton().click();
    await vi.waitFor(() => expect(mocks.assign).toHaveBeenCalledTimes(2));
    await instructionsBox().fill("Look into the other flaky test");
    await sendButton().click();
    await vi.waitFor(() => expect(mocks.assign).toHaveBeenCalledTimes(3));

    const ids = mocks.assign.mock.calls.map(([call]) => call.input.assignmentId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("asks which thread when none was chosen from a row", async () => {
    setup();
    mocks.assign.mockResolvedValue(success(assignment({ childThreadId: OTHER })));
    const { ui, onClose } = dialog({ initialThreadId: null });
    await using _screen = await render(ui);

    await instructionsBox().fill("Look into the flaky test");
    await expect.element(sendButton()).toBeDisabled();
    await page.getByRole("combobox", { name: "Send to" }).click();
    await page.getByRole("option", { name: "Other thread" }).click();
    await expect.element(sendButton()).toBeEnabled();
    await sendButton().click();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(mocks.assign.mock.calls[0]?.[0].input.childThreadId).toBe(OTHER);
  });

  it("says the thread is no longer under this one when it leaves while the dialog is open", async () => {
    setup();
    const first = dialog({ initialThreadId: WORKER });
    await using screen = await render(first.ui);
    await instructionsBox().fill("Look into the flaky test");
    await expect.element(sendButton()).toBeEnabled();

    await screen.rerender(dialog({ threads: [{ id: OTHER, title: "Other thread" }] }).ui);

    await expect
      .element(
        page.getByText(
          "That thread is no longer directly under this coordinator. Close this and pick another thread.",
        ),
      )
      .toBeVisible();
    await expect.element(sendButton()).toBeDisabled();
  });
});
