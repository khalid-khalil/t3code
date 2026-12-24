import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { CheckIcon, Link2Icon } from "lucide-react";
import { useId, useState } from "react";

import { useProjects, useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { textDirection } from "../../textDirection";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { coordinatorCandidates } from "./coordinateUnder.logic";
import {
  type CoordinateUnderRequest,
  useApplyCoordinationChange,
  useCoordinateUnderRequest,
} from "./coordinationActions";

export { openCoordinateUnderDialog, useApplyCoordinationChange } from "./coordinationActions";

/** Mounted once, where the other root dialogs are; opened by `openCoordinateUnderDialog`. */
export function CoordinateUnderDialogHost() {
  const request = useCoordinateUnderRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useCoordinateUnderRequest.getState().request === request)
      useCoordinateUnderRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <CoordinateUnderDialog request={request} close={close} />
    </DialogWindow>
  );
}

function CoordinateUnderDialog({
  request,
  close,
}: {
  request: CoordinateUnderRequest;
  close: () => void;
}) {
  const gt = useGT();
  const apply = useApplyCoordinationChange();
  const thread = useQuietThreadShell(scopeThreadRef(request.environmentId, request.threadId));
  const shells = useQuietThreadShells();
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<ThreadId | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<ThreadId | null>(null);
  const listId = useId();

  const candidates =
    thread === null
      ? []
      : coordinatorCandidates({
          thread,
          shells,
          projectTitleById: new Map(
            projects
              .filter((project) => project.environmentId === request.environmentId)
              .map((project) => [project.id, project.title]),
          ),
          query,
        });
  const selected = candidates.find(({ shell }) => shell.id === selectedId)?.shell ?? null;
  const hiddenSelection = selectedId !== null && selected === null;
  const optionId = (id: ThreadId) => `${listId}-${id}`;
  const activeIndex = candidates.findIndex(({ shell }) => shell.id === activeId);

  const submit = async () => {
    if (busy || thread === null || selected === null) return;
    setBusy(true);
    setRefusal(null);
    const error = await apply(
      request.environmentId,
      [
        {
          threadId: thread.id,
          coordinatorThreadId: selected.id,
          expectedCoordinatorThreadId: thread.coordination?.coordinatorThreadId ?? null,
        },
      ],
      gt`Coordinated by ${{ title: selected.title }}`,
    );
    setBusy(false);
    if (error === null) close();
    else setRefusal(error);
  };

  // The search box keeps focus; arrows move the highlighted option and Enter picks it.
  const moveActive = (delta: 1 | -1) => {
    const next = candidates[Math.min(Math.max(activeIndex + delta, 0), candidates.length - 1)];
    if (!next) return;
    setActiveId(next.shell.id);
    document.getElementById(optionId(next.shell.id))?.scrollIntoView({ block: "nearest" });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <Link2Icon aria-hidden className="size-4" />
                <T>Coordinate under…</T>
              </span>
            </DialogTitle>
            <DialogDescription>
              <T>
                The coordinator can see this thread's status, assign it work, and receive its
                results. It gets no extra access.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Input
              aria-label={gt`Search threads`}
              dir="auto"
              autoFocus
              placeholder={gt`Search by thread or project`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={
                activeIndex === -1 ? undefined : optionId(candidates[activeIndex]!.shell.id)
              }
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  moveActive(event.key === "ArrowDown" ? 1 : -1);
                } else if (event.key === "Enter" && activeIndex !== -1) {
                  const active = candidates[activeIndex]!.shell;
                  if (active.id !== selectedId) {
                    event.preventDefault();
                    setSelectedId(active.id);
                  }
                }
              }}
            />
            <div
              id={listId}
              role="listbox"
              aria-label={gt`Coordinators`}
              className="mt-3 flex max-h-72 min-h-0 flex-col overflow-y-auto"
            >
              {candidates.map(({ shell, projectTitle }) => {
                const isSelected = shell.id === selectedId;
                return (
                  <div
                    key={shell.id}
                    id={optionId(shell.id)}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={busy}
                    data-active={shell.id === activeId ? "" : undefined}
                    onClick={() => {
                      if (busy) return;
                      setSelectedId(shell.id);
                      setActiveId(shell.id);
                    }}
                    className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-none hover:bg-accent data-active:bg-accent aria-selected:bg-accent"
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate" dir={textDirection(shell.title)}>
                        {shell.title}
                      </span>
                      {projectTitle === null ? null : (
                        <span className="truncate text-xs text-muted-foreground">
                          {projectTitle}
                        </span>
                      )}
                    </span>
                    {isSelected ? <CheckIcon aria-hidden className="size-4 shrink-0" /> : null}
                  </div>
                );
              })}
              {candidates.length === 0 ? (
                <p className="px-2 py-3 text-sm text-muted-foreground">
                  {query.trim() === "" ? (
                    <T>No thread can lead this one.</T>
                  ) : (
                    <T>No threads match.</T>
                  )}
                </p>
              ) : null}
            </div>
            {hiddenSelection ? (
              <p className="mt-3 text-sm text-muted-foreground">
                <T>The thread you picked does not match this search. Clear the search to use it.</T>
              </p>
            ) : null}
            {refusal === null ? null : (
              <p role="alert" className="mt-3 text-sm text-error">
                {refusal}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || selected === null}>
              <T>Coordinate</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
