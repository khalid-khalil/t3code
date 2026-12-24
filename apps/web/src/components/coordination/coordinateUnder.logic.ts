import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  THREAD_COORDINATION_MAX_DEPTH,
} from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

export const COORDINATE_UNDER_RESULT_LIMIT = 50;

type CandidateShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "title" | "updatedAt" | "archivedAt" | "lineage"
> & { readonly coordination?: { readonly coordinatorThreadId: ThreadId } | null | undefined };

/** Subagents, side chats, workflow steps and archived threads cannot be coordinated. */
export function canCoordinateThread(thread: Pick<CandidateShell, "archivedAt" | "lineage">) {
  return thread.archivedAt === null && isListedThreadLineage(thread.lineage);
}

/** The threads below `threadId` in the shells, so none of them is offered as its coordinator. */
export function coordinatedDescendantIds(
  threadId: ThreadId,
  shells: ReadonlyArray<Pick<CandidateShell, "id" | "coordination">>,
): ReadonlySet<ThreadId> {
  const childrenOf = new Map<ThreadId, ThreadId[]>();
  for (const shell of shells) {
    const parent = shell.coordination?.coordinatorThreadId;
    if (parent === undefined) continue;
    const children = childrenOf.get(parent);
    if (children) children.push(shell.id);
    else childrenOf.set(parent, [shell.id]);
  }
  const found = new Set<ThreadId>();
  const pending = [threadId];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const child of childrenOf.get(id) ?? []) {
      if (found.has(child) || child === threadId) continue;
      found.add(child);
      pending.push(child);
    }
  }
  return found;
}

/** Levels below `threadId` in the shells, 0 for none; stops at the depth limit and on a cycle. */
function levelsBelow(
  threadId: ThreadId,
  childrenOf: ReadonlyMap<ThreadId, ReadonlyArray<ThreadId>>,
  seen: ReadonlySet<ThreadId> = new Set([threadId]),
): number {
  if (seen.size > THREAD_COORDINATION_MAX_DEPTH) return 0;
  let deepest = 0;
  for (const child of childrenOf.get(threadId) ?? []) {
    if (seen.has(child)) continue;
    deepest = Math.max(deepest, 1 + levelsBelow(child, childrenOf, new Set([...seen, child])));
  }
  return deepest;
}

/** Coordinators above `threadId` in the shells; stops on a cycle. */
function levelsAbove(threadId: ThreadId, coordinatorOf: ReadonlyMap<ThreadId, ThreadId>): number {
  const seen = new Set<ThreadId>([threadId]);
  let next = coordinatorOf.get(threadId);
  while (next !== undefined && !seen.has(next)) {
    seen.add(next);
    next = coordinatorOf.get(next);
  }
  return seen.size - 1;
}

/**
 * The coordinators a thread can be put under: threads of the same environment in any project,
 * newest first, narrowed by the query against title and project name. Subagents, side chats,
 * archived threads, the thread itself, its descendants and coordinators that would make the
 * tree deeper than allowed never qualify; the server still decides.
 */
export function coordinatorCandidates<T extends CandidateShell>(input: {
  readonly thread: Pick<CandidateShell, "environmentId" | "id" | "coordination">;
  readonly shells: ReadonlyArray<T>;
  readonly projectTitleById: ReadonlyMap<string, string>;
  readonly query: string;
  readonly limit?: number;
}): ReadonlyArray<{ readonly shell: T; readonly projectTitle: string | null }> {
  const { thread } = input;
  const needle = input.query.trim().toLowerCase();
  const sameEnvironment = input.shells.filter(
    (shell) => shell.environmentId === thread.environmentId,
  );
  const excluded = coordinatedDescendantIds(thread.id, sameEnvironment);
  const currentCoordinator = thread.coordination?.coordinatorThreadId;
  const coordinatorOf = new Map<ThreadId, ThreadId>();
  const childrenOf = new Map<ThreadId, ThreadId[]>();
  for (const shell of sameEnvironment) {
    const parent = shell.coordination?.coordinatorThreadId;
    if (parent === undefined || shell.id === thread.id) continue;
    coordinatorOf.set(shell.id, parent);
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), shell.id]);
  }
  const below = levelsBelow(thread.id, childrenOf);
  const fits = (candidate: ThreadId) =>
    levelsAbove(candidate, coordinatorOf) + 2 + below <= THREAD_COORDINATION_MAX_DEPTH;
  return sameEnvironment
    .filter(
      (shell) =>
        shell.id !== thread.id &&
        shell.id !== currentCoordinator &&
        canCoordinateThread(shell) &&
        !excluded.has(shell.id) &&
        fits(shell.id),
    )
    .map((shell) => ({ shell, projectTitle: input.projectTitleById.get(shell.projectId) ?? null }))
    .filter(
      ({ shell, projectTitle }) =>
        needle === "" ||
        shell.title.toLowerCase().includes(needle) ||
        (projectTitle?.toLowerCase().includes(needle) ?? false),
    )
    .toSorted((a, b) =>
      a.shell.updatedAt < b.shell.updatedAt ? 1 : a.shell.updatedAt > b.shell.updatedAt ? -1 : 0,
    )
    .slice(0, input.limit ?? COORDINATE_UNDER_RESULT_LIMIT);
}
