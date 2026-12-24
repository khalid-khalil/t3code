import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CoordinationAssignment } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { ThreadDetailsControl } from "../ThreadDetailsControl";
import { CoordinationStatus } from "./CoordinationStatus";
import {
  ASSIGNMENT_STATUS_PRESENTATION,
  canCancelAssignment,
  canDeliverResult,
  isOpenAssignment,
  isUnreadResult,
  textPreview,
} from "./coordinationWork.logic";

type Assignment = OrchestrationV2CoordinationAssignment;

function TextBlock({
  label,
  text,
  expanded,
  note,
}: {
  readonly label: string;
  readonly text: string;
  readonly expanded: boolean;
  readonly note?: string | undefined;
}) {
  const preview = textPreview(text);
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-2xs font-medium text-muted-foreground">{label}</span>
      <p
        {...(expanded ? { tabIndex: 0, role: "region", "aria-label": label } : {})}
        className={
          expanded
            ? "max-h-64 overflow-y-auto border-s-2 border-border ps-2 text-xs/relaxed wrap-anywhere whitespace-pre-wrap text-foreground/80 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            : "border-s-2 border-border ps-2 text-xs/relaxed wrap-anywhere whitespace-pre-wrap text-foreground/80"
        }
      >
        {expanded ? text.trim() : preview.text}
      </p>
      {note ? <span className="text-2xs text-muted-foreground">{note}</span> : null}
    </div>
  );
}

function WorkRow({
  assignment,
  role,
  counterpartTitle,
  busy,
  canOperate,
  onDeliver,
  onAcknowledge,
  onCancel,
}: {
  readonly assignment: Assignment;
  readonly role: "coordinator" | "child";
  readonly counterpartTitle: string | null;
  readonly busy: boolean;
  readonly canOperate: boolean;
  readonly onDeliver: (assignment: Assignment) => void;
  readonly onAcknowledge: (assignment: Assignment) => void;
  readonly onCancel: (assignment: Assignment) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const status = ASSIGNMENT_STATUS_PRESENTATION[assignment.status];
  const result = assignment.result;
  const clipped =
    textPreview(assignment.instructions).clipped ||
    (result !== null && textPreview(result.text).clipped);
  const counterpart = counterpartTitle ?? gt`another thread`;
  const when = formatRelativeTimeLabel(assignment.completedAt ?? assignment.createdAt, m, nowMs);
  const open = isOpenAssignment(assignment);
  const sentAgo =
    assignment.deliveredAt === null
      ? ""
      : formatRelativeTimeLabel(assignment.deliveredAt, m, nowMs);
  const unread = role === "coordinator" && isUnreadResult(assignment);

  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-lg px-2.5 py-2">
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
        <CoordinationStatus
          tone={status.tone}
          label={m(status.label)}
          className="font-medium text-foreground"
        />
        <span className="shrink-0 text-muted-foreground">{when}</span>
      </div>
      <p className="min-w-0 truncate text-sm text-foreground/80">
        {role === "coordinator"
          ? gt`To ${{ title: counterpart }}`
          : gt`From ${{ title: counterpart }}`}
      </p>
      <TextBlock label={gt`Instructions`} text={assignment.instructions} expanded={expanded} />
      {result === null ? null : (
        <TextBlock
          label={gt`Result`}
          text={result.text}
          expanded={expanded}
          note={
            result.truncated
              ? gt`This result was shortened. The full reply is in the thread.`
              : undefined
          }
        />
      )}
      <p className="text-2xs text-muted-foreground">
        {assignment.status === "cancelled" && assignment.result === null
          ? gt`Cancelled before it started.`
          : assignment.status === "cancelled"
            ? gt`The thread's run was cancelled.`
            : open
              ? gt`The result comes back here when the work finishes.`
              : assignment.deliveredAt === null
                ? gt`The result has not been sent to the coordinator.`
                : gt`Sent to the coordinator ${{ when: sentAgo }}.`}
        {assignment.acknowledgedAt === null || assignment.status === "cancelled" ? null : (
          <> {gt`Marked read.`}</>
        )}
      </p>
      <div className="flex flex-wrap items-center gap-1">
        {clipped ? (
          <ThreadDetailsControl
            part="meta"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? gt`Show less` : gt`Show full text`}
          </ThreadDetailsControl>
        ) : null}
        {canOperate && canCancelAssignment(assignment) ? (
          <ThreadDetailsControl part="meta" disabled={busy} onClick={() => onCancel(assignment)}>
            <T>Cancel</T>
          </ThreadDetailsControl>
        ) : null}
        {canOperate && canDeliverResult(assignment) ? (
          <ThreadDetailsControl part="meta" disabled={busy} onClick={() => onDeliver(assignment)}>
            <T>Send result to coordinator</T>
          </ThreadDetailsControl>
        ) : null}
        {canOperate && unread ? (
          <ThreadDetailsControl
            part="meta"
            disabled={busy}
            onClick={() => onAcknowledge(assignment)}
          >
            <T>Mark read</T>
          </ThreadDetailsControl>
        ) : null}
      </div>
      {assignment.status === "running" ? (
        <p className="text-2xs text-muted-foreground">
          <T>Stop the thread to cancel running work</T>
        </p>
      ) : null}
    </li>
  );
}

export function CoordinationWorkList({
  threadId,
  assignments,
  titleOf,
  busyIds,
  canOperate,
  onDeliver,
  onAcknowledge,
  onCancel,
}: {
  readonly threadId: ThreadId;
  readonly assignments: ReadonlyArray<Assignment>;
  readonly titleOf: (threadId: ThreadId) => string | null;
  readonly busyIds: ReadonlySet<string>;
  readonly canOperate: boolean;
  readonly onDeliver: (assignment: Assignment) => void;
  readonly onAcknowledge: (assignment: Assignment) => void;
  readonly onCancel: (assignment: Assignment) => void;
}) {
  const gt = useGT();
  return (
    <ul className="flex flex-col" aria-label={gt`Coordination work`}>
      {assignments.map((assignment) => {
        const role = assignment.coordinatorThreadId === threadId ? "coordinator" : "child";
        return (
          <WorkRow
            key={assignment.id}
            assignment={assignment}
            role={role}
            counterpartTitle={titleOf(
              role === "coordinator" ? assignment.childThreadId : assignment.coordinatorThreadId,
            )}
            busy={busyIds.has(assignment.id)}
            canOperate={canOperate}
            onDeliver={onDeliver}
            onAcknowledge={onAcknowledge}
            onCancel={onCancel}
          />
        );
      })}
    </ul>
  );
}
