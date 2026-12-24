import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadCoordinationChange } from "@t3tools/contracts/orchestrationV2";
import { invertThreadCoordinationChanges } from "@t3tools/shared/threadCoordination";
import { useGT, useMessages } from "gt-react";
import { create } from "zustand";

import { randomUUID } from "../../lib/utils";
import { readQuietThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { toastManager } from "../ui/toast";

export type CoordinateUnderRequest = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

export const useCoordinateUnderRequest = create<{
  request: (CoordinateUnderRequest & { key: string }) | null;
}>(() => ({
  request: null,
}));

export function openCoordinateUnderDialog(request: CoordinateUnderRequest) {
  useCoordinateUnderRequest.setState({ request: { ...request, key: randomUUID() } });
}

/** Server refusals name threads by id; show their titles where this client knows them. */
export function withThreadTitles(
  text: string,
  shells: ReadonlyArray<{ readonly id: string; readonly title: string }>,
): string {
  let named = text;
  for (const shell of shells) {
    if (named.includes(shell.id)) named = named.split(shell.id).join(`"${shell.title}"`);
  }
  return named;
}

/**
 * Applies one coordination change, stating what the caller saw so a stale view is refused. On
 * success it offers an undo; the result is the refusal text, or null when the change applied.
 */
export function useApplyCoordinationChange(onApplied?: () => void) {
  const gt = useGT();
  const m = useMessages();
  const applyCoordination = useOrchestrationCommand(threadEnvironment.applyCoordination, {
    reportFailure: false,
  });
  const apply = async (
    environmentId: EnvironmentId,
    changes: ReadonlyArray<OrchestrationV2ThreadCoordinationChange>,
    done: string,
  ): Promise<string | null> => {
    const result = await applyCoordination({
      environmentId,
      input: { threadId: changes[0]!.threadId, changes },
    });
    if (result._tag === "Failure") {
      return withThreadTitles(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
        // Read only when a refusal needs titles, so menus don't re-render on every thread change.
        readQuietThreadShells(),
      );
    }
    onApplied?.();
    const undo = invertThreadCoordinationChanges(changes);
    toastManager.add({
      type: "success",
      title: done,
      ...(undo.length === 0
        ? {}
        : {
            actionProps: {
              children: gt`Undo`,
              onClick: () =>
                void apply(environmentId, undo, gt`Coordination change undone`).then((error) => {
                  if (error === null) return;
                  toastManager.add({
                    type: "error",
                    title: gt`Coordination was not changed`,
                    description: error,
                  });
                }),
            },
          }),
    });
    return null;
  };
  return apply;
}
