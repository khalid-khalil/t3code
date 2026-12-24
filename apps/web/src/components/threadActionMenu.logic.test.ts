import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });

  it("offers top level for nested rows and a reset only for this device's choice", () => {
    const flatten = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [item.id, ...flatten(item.children ?? [])]);
    const ids = (nested: boolean, overridden: boolean) =>
      flatten(
        buildSidebarThreadMenuItems({
          ...baseState,
          confirmsDelete: false,
          sidebarNesting: { nested, overridden },
        }),
      ).filter((id) => id.startsWith("sidebar-"));
    expect(ids(false, false)).toEqual([]);
    expect(ids(true, false)).toEqual(["sidebar-top-level"]);
    expect(ids(true, true)).toEqual(["sidebar-top-level", "sidebar-nesting-reset"]);
    expect(ids(false, true)).toEqual(["sidebar-nesting-reset"]);
  });

  it("lists the threads a row can show under in a submenu open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      confirmsDelete: false,
      sidebarNesting: {
        nested: false,
        overridden: false,
        showUnder: [
          { key: "env:a", title: "Alpha" },
          { key: "env:b", title: "Beta" },
        ],
      },
    });
    const all = (list: ReadonlyArray<ContextMenuItem>): ContextMenuItem[] =>
      list.flatMap((item) => [item, ...all(item.children ?? [])]);
    const submenu = all(items).find((item) => item.id === "sidebar-show-under");
    expect(submenu?.disabled).toBeFalsy();
    expect(submenu?.children?.map(({ id, label, disabled }) => ({ id, label, disabled }))).toEqual([
      { id: "sidebar-show-under:env:a", label: "Alpha", disabled: undefined },
      { id: "sidebar-show-under:env:b", label: "Beta", disabled: undefined },
    ]);
  });

  it("keeps the real coordination link apart from this device's display choices", () => {
    const state = {
      ...baseState,
      confirmsDelete: false,
      sidebarNesting: {
        nested: true,
        overridden: true,
        showUnder: [{ key: "env:a", title: "Alpha" }],
      },
    };
    const organize = (coordination?: { coordinated: boolean }) =>
      buildSidebarThreadMenuItems({ ...state, ...(coordination ? { coordination } : {}) }).find(
        (item) => item.id === "organize",
      )?.children ?? [];
    expect(organize().map((item) => item.id)).toEqual([
      "sidebar-show-under",
      "sidebar-top-level",
      "sidebar-nesting-reset",
    ]);
    expect(organize().find((item) => item.id === "sidebar-show-under")?.label).toBe(
      "Show under… (this device)",
    );
    const unlinked = organize({ coordinated: false });
    expect(unlinked.map((item) => item.id)).toEqual([
      "sidebar-show-under",
      "sidebar-top-level",
      "sidebar-nesting-reset",
      "coordinate-under",
    ]);
    expect(unlinked.find((item) => item.id === "coordinate-under")?.separatorBefore).toBe(true);
    expect(organize({ coordinated: true }).map((item) => item.id)).toEqual([
      "sidebar-show-under",
      "sidebar-top-level",
      "sidebar-nesting-reset",
      "coordinate-under",
      "coordination-stop",
    ]);
  });

  it("disables the real link actions for read-only clients but not display choices", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      confirmsDelete: false,
      sidebarNesting: { nested: true, overridden: false },
      coordination: { coordinated: true },
    });
    const children = items.find((item) => item.id === "organize")?.children ?? [];
    const byId = (id: string) => children.find((item) => item.id === id);
    expect(byId("coordinate-under")?.disabled).toBe(true);
    expect(byId("coordination-stop")?.disabled).toBe(true);
    expect(byId("sidebar-top-level")?.disabled).toBeFalsy();
  });
});
