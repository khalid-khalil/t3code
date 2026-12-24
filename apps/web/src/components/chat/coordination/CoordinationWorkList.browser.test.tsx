import { CoordinationAssignmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CoordinationAssignment } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../../test/render";
import { CoordinationWorkList } from "./CoordinationWorkList";

const COORDINATOR = ThreadId.make("coordinator");
const CHILD = ThreadId.make("child");
const TITLES = new Map([
  [COORDINATOR, "Lead thread"],
  [CHILD, "Worker thread"],
]);

function assignment(
  overrides: Partial<Omit<OrchestrationV2CoordinationAssignment, "id">> & { readonly id: string },
): OrchestrationV2CoordinationAssignment {
  const { id, ...rest } = overrides;
  return {
    id: CoordinationAssignmentId.make(id),
    coordinatorThreadId: COORDINATOR,
    childThreadId: CHILD,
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
    ...rest,
  };
}

function setup(
  assignments: ReadonlyArray<OrchestrationV2CoordinationAssignment>,
  options: { readonly canOperate?: boolean; readonly threadId?: ThreadId } = {},
) {
  const handlers = { onDeliver: vi.fn(), onAcknowledge: vi.fn(), onCancel: vi.fn() };
  const ui = (
    <CoordinationWorkList
      threadId={options.threadId ?? COORDINATOR}
      assignments={assignments}
      titleOf={(id) => TITLES.get(id) ?? null}
      busyIds={new Set()}
      canOperate={options.canOperate ?? true}
      {...handlers}
    />
  );
  return { ui, handlers };
}

describe("CoordinationWorkList", () => {
  it("shows each status in words", async () => {
    const { ui } = setup([
      assignment({ id: "a-queued", status: "queued" }),
      assignment({ id: "a-running", status: "running" }),
      assignment({ id: "a-done", status: "completed", completedAt: "2026-12-01T11:00:00.000Z" }),
      assignment({ id: "a-failed", status: "failed", completedAt: "2026-12-01T11:00:00.000Z" }),
      assignment({
        id: "a-cancelled",
        status: "cancelled",
        completedAt: "2026-12-01T11:00:00.000Z",
      }),
    ]);
    await using screen = await render(ui);

    for (const label of ["Queued", "Running", "Done", "Failed", "Cancelled"]) {
      await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
    }
  });

  it("cancels queued work and says a running thread must be stopped instead", async () => {
    const queued = assignment({ id: "a-queued", status: "queued" });
    const running = assignment({ id: "a-running", status: "running" });
    const { ui, handlers } = setup([queued, running]);
    await using screen = await render(ui);

    await expect.element(screen.getByText("Stop the thread to cancel running work")).toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();

    expect(handlers.onCancel).toHaveBeenCalledExactlyOnceWith(queued);
  });

  it("explains work cancelled before it started", async () => {
    const { ui } = setup([
      assignment({ id: "a-1", status: "cancelled", completedAt: "2026-12-01T11:00:00.000Z" }),
    ]);
    await using screen = await render(ui);

    await expect.element(screen.getByText("Cancelled before it started.")).toBeVisible();
  });

  it("explains a run that was cancelled after it produced a result", async () => {
    const { ui } = setup([
      assignment({
        id: "a-1",
        status: "cancelled",
        completedAt: "2026-12-01T11:00:00.000Z",
        result: { text: "Partial notes", truncated: false },
      }),
    ]);
    await using screen = await render(ui);

    await expect.element(screen.getByText("The thread's run was cancelled.")).toBeVisible();
    await expect.element(screen.getByText("Cancelled before it started.")).not.toBeInTheDocument();
  });

  it("sends a finished result that was never delivered", async () => {
    const finished = assignment({
      id: "a-1",
      status: "completed",
      completedAt: "2026-12-01T11:00:00.000Z",
      result: { text: "All done", truncated: false },
    });
    const { ui, handlers } = setup([finished]);
    await using screen = await render(ui);

    await expect
      .element(screen.getByText("The result has not been sent to the coordinator."))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send result to coordinator" }).click();

    expect(handlers.onDeliver).toHaveBeenCalledExactlyOnceWith(finished);
  });

  it("marks an unread result read", async () => {
    const finished = assignment({
      id: "a-1",
      status: "completed",
      completedAt: "2026-12-01T11:00:00.000Z",
      deliveredAt: "2026-12-01T11:01:00.000Z",
      result: { text: "All done", truncated: false },
    });
    const { ui, handlers } = setup([finished]);
    await using screen = await render(ui);

    await expect
      .element(screen.getByRole("button", { name: "Send result to coordinator" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Mark read" }).click();

    expect(handlers.onAcknowledge).toHaveBeenCalledExactlyOnceWith(finished);
  });

  it("offers no mark read once the result was read, and none to the child", async () => {
    const read = assignment({
      id: "a-1",
      status: "completed",
      completedAt: "2026-12-01T11:00:00.000Z",
      deliveredAt: "2026-12-01T11:01:00.000Z",
      acknowledgedAt: "2026-12-01T11:02:00.000Z",
    });
    const { ui } = setup([read]);
    await using screen = await render(ui);
    expect(screen.container.textContent).toContain("Marked read.");
    await expect.element(screen.getByRole("button", { name: "Mark read" })).not.toBeInTheDocument();

    const unread = setup([{ ...read, acknowledgedAt: null }], { threadId: CHILD });
    await screen.rerender(unread.ui);
    await expect.element(screen.getByRole("button", { name: "Mark read" })).not.toBeInTheDocument();
  });

  it("shows no action buttons without permission to operate", async () => {
    const { ui } = setup(
      [
        assignment({ id: "a-queued", status: "queued" }),
        assignment({
          id: "a-done",
          status: "completed",
          completedAt: "2026-12-01T11:00:00.000Z",
          result: { text: "All done", truncated: false },
        }),
      ],
      { canOperate: false },
    );
    await using screen = await render(ui);

    await expect.element(screen.getByText("Queued", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  });

  it("collapses long text and expands it into a focusable region", async () => {
    const long = `${"word ".repeat(120)}END`;
    const { ui } = setup([assignment({ id: "a-1", instructions: long })]);
    await using screen = await render(ui);

    const toggle = screen.getByRole("button", { name: "Show full text" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("END")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("region")).not.toBeInTheDocument();

    await toggle.click();

    await expect
      .element(screen.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
    const region = screen.getByRole("region", { name: "Instructions" });
    await expect.element(region).toHaveAttribute("tabindex", "0");
    expect(region.element().textContent?.endsWith("END")).toBe(true);
    (region.element() as HTMLElement).focus();
    await expect.element(region).toHaveFocus();
  });
});
