import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CoordinationAssignmentId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { randomUUID } from "../../../lib/utils";
import { useQuietThreadShells } from "../../../state/entities";
import { withThreadTitles } from "../../coordination/coordinationActions";
import { orchestrationEnvironment } from "../../../state/orchestration";
import { useOrchestrationCommand } from "../../../state/use-orchestration-command";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import {
  assignmentSignature,
  coordinationWorkRefusalReason,
  instructionsProblem,
  nextAssignmentIdSlot,
} from "./coordinationWork.logic";

export interface AssignableThread {
  readonly id: ThreadId;
  readonly title: string;
}

/**
 * Sends instructions to a thread under this one. The server checks the link and the usual send
 * rules, so a refusal comes back as a sentence and the dialog stays open with the text intact.
 */
export function AssignWorkDialog({
  environmentId,
  coordinatorThreadId,
  coordinatorTitle,
  threads,
  initialThreadId,
  onClose,
  onAssigned,
}: {
  readonly environmentId: EnvironmentId;
  readonly coordinatorThreadId: ThreadId;
  readonly coordinatorTitle: string;
  readonly threads: ReadonlyArray<AssignableThread>;
  /** The thread chosen from its row; null asks which one. */
  readonly initialThreadId: ThreadId | null;
  readonly onClose: () => void;
  readonly onAssigned: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const assign = useOrchestrationCommand(orchestrationEnvironment.assignCoordinationWork, {
    reportFailure: false,
  });
  const shells = useQuietThreadShells();
  // A row's thread may have been archived or unlinked since; then the picker asks again.
  const initial =
    initialThreadId !== null && threads.some((candidate) => candidate.id === initialThreadId)
      ? initialThreadId
      : null;
  const [childId, setChildId] = useState<ThreadId | null>(
    initial ?? (threads.length === 1 ? (threads[0]?.id ?? null) : null),
  );
  const [instructions, setInstructions] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idSlot = useRef<ReturnType<typeof nextAssignmentIdSlot<CoordinationAssignmentId>> | null>(
    null,
  );
  const child = threads.find((candidate) => candidate.id === childId) ?? null;
  const problem = instructionsProblem(instructions);
  const canSend = !sending && child !== null && problem === null;
  const length = instructions.trim().length;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    idSlot.current = nextAssignmentIdSlot(
      idSlot.current,
      assignmentSignature(child.id, instructions),
      () => CoordinationAssignmentId.make(randomUUID()),
    );
    const result = await assign({
      environmentId,
      input: {
        assignmentId: idSlot.current.id,
        coordinatorThreadId,
        childThreadId: child.id,
        instructions: instructions.trim(),
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setError(
        coordinationWorkRefusalReason(failure) === "notCoordinated"
          ? gt`That thread is no longer directly under this coordinator. Refresh and try again.`
          : withThreadTitles(
              thrownErrorMessage(failure, m) ??
                gt`The work was not sent. Check the connection and try again.`,
              shells,
            ),
      );
      return;
    }
    // A refusal at send time comes back as failed work, not an error: say so and stay open.
    if (result.value.status === "failed") {
      onAssigned();
      setError(
        withThreadTitles(
          result.value.result?.text.trim() ||
            gt`The thread refused the work. Check its settings and try again.`,
          shells,
        ),
      );
      idSlot.current = null;
      return;
    }
    onAssigned();
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Assign work</T>
            </DialogTitle>
            <DialogDescription>
              {gt`${{ title: coordinatorTitle }} sends these instructions to the thread you pick. The thread's final reply comes back as the result. This does not give either thread access to the other.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {initial === null && threads.length !== 1 ? (
              <div className="flex flex-col gap-1.5">
                <Label id="assign-work-thread-label">
                  <T>Send to</T>
                </Label>
                <Select
                  value={childId ?? ""}
                  disabled={sending}
                  onValueChange={(value) => {
                    if (value !== null) setChildId(value as ThreadId);
                  }}
                >
                  <SelectTrigger aria-labelledby="assign-work-thread-label">
                    <SelectValue>{child?.title ?? gt`Choose a thread`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {threads.map((candidate) => (
                      <SelectItem key={candidate.id} value={candidate.id} label={candidate.title}>
                        {candidate.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {child === null
                  ? gt`That thread is no longer directly under this coordinator. Close this and pick another thread.`
                  : gt`Sending to ${{ title: child.title }}`}
              </p>
            )}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="assign-work-instructions">
                <T>Instructions</T>
              </Label>
              <Textarea
                id="assign-work-instructions"
                value={instructions}
                disabled={sending}
                rows={6}
                autoFocus
                aria-invalid={problem === "tooLong"}
                aria-describedby="assign-work-instructions-hint"
                placeholder={gt`Say what to do and what a good result looks like.`}
                onChange={(event) => setInstructions(event.target.value)}
              />
              <p
                id="assign-work-instructions-hint"
                className={
                  problem === "tooLong"
                    ? "text-xs text-destructive-foreground"
                    : "text-xs text-muted-foreground"
                }
              >
                {problem === "tooLong"
                  ? gt`Instructions are ${{ length }} characters. The limit is ${{ max: COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS }}.`
                  : gt`Up to ${{ max: COORDINATION_ASSIGNMENT_MAX_INSTRUCTIONS }} characters.`}
              </p>
            </div>
            {error === null ? null : (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={sending} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSend}>
              {sending ? <Spinner /> : null}
              {sending ? gt`Sending…` : gt`Send`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
