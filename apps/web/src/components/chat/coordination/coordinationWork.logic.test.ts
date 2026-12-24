import { CoordinationAssignmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS,
  type OrchestrationV2CoordinationAssignment,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  assignmentSignature,
  canCancelAssignment,
  canDeliverResult,
  coordinationWorkRefusalReason,
  effectiveWakeOnResult,
  hasOpenWork,
  instructionsProblem,
  isUnreadResult,
  linkedByAgentThreadId,
  nextAssignmentIdSlot,
  splitCoordinationWork,
  textPreview,
  threadStatusTone,
} from "./coordinationWork.logic.ts";

const thread = (value: string) => ThreadId.make(value);

function assignment(
  key: string,
  overrides: Partial<OrchestrationV2CoordinationAssignment> & {
    readonly coordinator?: string;
    readonly child?: string;
  } = {},
): OrchestrationV2CoordinationAssignment {
  const { coordinator, child, ...rest } = overrides;
  return {
    id: CoordinationAssignmentId.make(key),
    coordinatorThreadId: thread(coordinator ?? "master"),
    childThreadId: thread(child ?? "child"),
    instructions: "Do the thing",
    status: "queued",
    createdBy: { actor: "user" },
    createdAt: `2026-12-1${key.length}T00:00:00.000Z`,
    updatedAt: "2026-12-10T00:00:00.000Z",
    childRunId: null,
    result: null,
    completedAt: null,
    deliveredAt: null,
    acknowledgedAt: null,
    ...rest,
  };
}

describe("splitCoordinationWork", () => {
  it("separates sent from received work, newest first, and counts unread results and open work", () => {
    const work = [
      assignment("a", { status: "completed", createdAt: "2026-12-01T00:00:00.000Z" }),
      assignment("b", { status: "running", createdAt: "2026-12-02T00:00:00.000Z" }),
      assignment("c", {
        status: "failed",
        acknowledgedAt: "2026-12-05T00:00:00.000Z",
        createdAt: "2026-12-03T00:00:00.000Z",
      }),
      assignment("d", {
        coordinator: "top",
        child: "master",
        createdAt: "2026-12-04T00:00:00.000Z",
      }),
    ];
    const split = splitCoordinationWork(thread("master"), work);
    expect(split.sent.map((entry) => entry.id)).toEqual(["c", "b", "a"]);
    expect(split.received.map((entry) => entry.id)).toEqual(["d"]);
    expect(split.unreadCount).toBe(1);
    expect(split.openCountByChild.get(thread("child"))).toBe(1);
  });
});

describe("assignment state", () => {
  it("treats queued and running as open and finished work as unread until acknowledged", () => {
    expect(hasOpenWork([assignment("a", { status: "completed" })])).toBe(false);
    expect(hasOpenWork([assignment("a", { status: "queued" })])).toBe(true);
    expect(isUnreadResult(assignment("a", { status: "running" }))).toBe(false);
    expect(isUnreadResult(assignment("a", { status: "interrupted" }))).toBe(true);
    expect(isUnreadResult(assignment("a", { status: "completed", acknowledgedAt: "x" }))).toBe(
      false,
    );
  });

  it("offers delivery only for finished work that was not sent", () => {
    expect(canDeliverResult(assignment("a", { status: "completed" }))).toBe(true);
    expect(canDeliverResult(assignment("a", { status: "completed", deliveredAt: "x" }))).toBe(
      false,
    );
    expect(canDeliverResult(assignment("a", { status: "running" }))).toBe(false);
  });
});

describe("textPreview", () => {
  it("keeps short text whole and cuts long text with an ellipsis", () => {
    expect(textPreview("  short  ")).toEqual({ text: "short", clipped: false });
    expect(textPreview("abcdefghij", 5)).toEqual({ text: "abcde…", clipped: true });
  });
});

describe("instructionsProblem", () => {
  it("refuses blank and oversized instructions", () => {
    expect(instructionsProblem("  \n ")).toBe("empty");
    expect(instructionsProblem("x".repeat(COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS))).toBeNull();
    expect(instructionsProblem("x".repeat(COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS + 1))).toBe(
      "tooLong",
    );
  });
});

describe("nextAssignmentIdSlot", () => {
  it("keeps the id for the same request and issues a new one when the request changes", () => {
    let counter = 0;
    const make = () => CoordinationAssignmentId.make(`id-${(counter += 1)}`);
    const first = nextAssignmentIdSlot(null, assignmentSignature(thread("c"), "Do it"), make);
    const retry = nextAssignmentIdSlot(first, assignmentSignature(thread("c"), " Do it "), make);
    const edited = nextAssignmentIdSlot(retry, assignmentSignature(thread("c"), "Do more"), make);
    expect(retry.id).toBe(first.id);
    expect(edited.id).not.toBe(first.id);
  });
});

describe("small mappers", () => {
  it("names who made a link", () => {
    expect(linkedByAgentThreadId(null)).toBeNull();
    expect(linkedByAgentThreadId({ actor: "user" })).toBeNull();
    expect(linkedByAgentThreadId({ actor: "agent", threadId: thread("x") })).toBe("x");
    expect(linkedByAgentThreadId({ actor: "agent" })).toBe("unknown");
  });

  it("maps thread status to a tone", () => {
    expect(threadStatusTone("working")).toBe("active");
    expect(threadStatusTone("approval")).toBe("attention");
    expect(threadStatusTone(null)).toBe("neutral");
  });
});

describe("canCancelAssignment", () => {
  it("allows only queued work", () => {
    expect(canCancelAssignment({ status: "queued" })).toBe(true);
    expect(canCancelAssignment({ status: "running" })).toBe(false);
    expect(canCancelAssignment({ status: "completed" })).toBe(false);
  });
});

describe("coordinationWorkRefusalReason", () => {
  it("reads the reason of a coordination work error and nothing else", () => {
    expect(
      coordinationWorkRefusalReason({
        _tag: "OrchestrationV2CoordinationWorkError",
        reason: "notCoordinated",
      }),
    ).toBe("notCoordinated");
    expect(coordinationWorkRefusalReason({ _tag: "Other", reason: "notCoordinated" })).toBeNull();
    expect(
      coordinationWorkRefusalReason({ _tag: "OrchestrationV2CoordinationWorkError", reason: "x" }),
    ).toBeNull();
    expect(coordinationWorkRefusalReason(null)).toBeNull();
    expect(coordinationWorkRefusalReason("text")).toBeNull();
  });
});

describe("effectiveWakeOnResult", () => {
  it("uses the server value without an override", () => {
    expect(effectiveWakeOnResult(null, true, 5)).toBe(true);
  });
  it("keeps the chosen value while the save is in flight, whatever reads land", () => {
    expect(effectiveWakeOnResult({ value: true, settledAt: null }, false, 999)).toBe(true);
  });
  it("keeps it until a read newer than the save lands", () => {
    expect(effectiveWakeOnResult({ value: true, settledAt: 100 }, false, 100)).toBe(true);
    expect(effectiveWakeOnResult({ value: true, settledAt: 100 }, false, 101)).toBe(false);
  });
});
