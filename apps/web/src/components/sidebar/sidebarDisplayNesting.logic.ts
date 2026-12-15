import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

type NestableThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "group" | "coordination"
> & { readonly delegatedFrom?: EnvironmentThreadShell["delegatedFrom"] | undefined };

/**
 * This device's sidebar display grouping, by scoped thread key. A key names the row to show the
 * thread under; null shows it at top level whatever its lineage or coordinator. Display only.
 */
export type SidebarDisplayParents = Readonly<Record<string, string | null>>;

const sidebarThreadKey = (thread: Pick<NestableThread, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * The rows a thread may show under, first choice first: this device's choice, the thread it was
 * delegated from, then its coordinator. An explicit null choice means none.
 */
function sidebarDisplayParentCandidates(
  thread: NestableThread,
  threadKey: string,
  displayParents: SidebarDisplayParents,
): string[] {
  const chosen = Object.hasOwn(displayParents, threadKey) ? displayParents[threadKey] : undefined;
  if (chosen === null) return [];
  const delegatedFrom = thread.delegatedFrom;
  const coordinatorThreadId = thread.coordination?.coordinatorThreadId;
  return [
    ...(chosen === undefined ? [] : [chosen]),
    ...(delegatedFrom == null
      ? []
      : [scopedThreadKey(scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId))]),
    ...(coordinatorThreadId === undefined
      ? []
      : [scopedThreadKey(scopeThreadRef(thread.environmentId, coordinatorThreadId))]),
  ];
}

/**
 * Moves each thread under the first of its candidate parents listed in the same list, environment
 * and project, when neither is in a thread group. Depth is capped at 1: a thread whose parent has
 * a parent in the list keeps its place, so chains and cycles cannot loop. `withParentKeys` names
 * every thread that has a parent in the list, nested or held back by the cap.
 */
export function nestSidebarThreads<T extends NestableThread>(
  threads: readonly T[],
  displayParents: SidebarDisplayParents,
): {
  readonly threads: readonly T[];
  readonly parentByKey: ReadonlyMap<string, string>;
  readonly withParentKeys: ReadonlySet<string>;
} {
  const keyOf = new Map<T, string>();
  const byKey = new Map<string, T>();
  for (const thread of threads) {
    const key = sidebarThreadKey(thread);
    keyOf.set(thread, key);
    byKey.set(key, thread);
  }
  const keyFor = (thread: T) => keyOf.get(thread) ?? sidebarThreadKey(thread);
  const parentOf = (thread: T): T | null => {
    if (thread.group) return null;
    for (const key of sidebarDisplayParentCandidates(thread, keyFor(thread), displayParents)) {
      const parent = byKey.get(key);
      if (
        parent &&
        parent !== thread &&
        !parent.group &&
        parent.environmentId === thread.environmentId &&
        parent.projectId === thread.projectId
      )
        return parent;
    }
    return null;
  };
  const childrenByParent = new Map<T, T[]>();
  const parentByKey = new Map<string, string>();
  const withParentKeys = new Set<string>();
  for (const thread of threads) {
    const parent = parentOf(thread);
    if (parent !== null) withParentKeys.add(keyFor(thread));
    if (parent === null || parentOf(parent) !== null) continue;
    const children = childrenByParent.get(parent);
    if (children) children.push(thread);
    else childrenByParent.set(parent, [thread]);
    parentByKey.set(keyFor(thread), keyFor(parent));
  }
  if (parentByKey.size === 0) return { threads, parentByKey, withParentKeys };
  const ordered: T[] = [];
  for (const thread of threads) {
    if (parentByKey.has(keyFor(thread))) continue;
    ordered.push(thread, ...(childrenByParent.get(thread) ?? []));
  }
  return { threads: ordered, parentByKey, withParentKeys };
}

/** A section's keys in drop-planning order: nested rows hold no place, except `keep`. */
export function sidebarOrderKeys(
  threads: ReadonlyArray<Pick<NestableThread, "environmentId" | "id">>,
  parentByKey: ReadonlyMap<string, string>,
  keep?: string,
): string[] {
  return threads.map(sidebarThreadKey).filter((key) => !parentByKey.has(key) || key === keep);
}

/**
 * The threads "Show under…" offers: others in the thread's section list, environment and project
 * that can hold children (no parent of their own in the list, not in a thread group), most
 * recently updated first.
 */
export function sidebarShowUnderCandidates<
  T extends NestableThread & Pick<EnvironmentThreadShell, "updatedAt">,
>(input: {
  readonly threads: readonly T[];
  readonly threadKey: string;
  readonly displayParents: SidebarDisplayParents;
  readonly limit?: number;
}): T[] {
  const { threads, threadKey } = input;
  const { withParentKeys } = nestSidebarThreads(threads, input.displayParents);
  const thread = threads.find((entry) => sidebarThreadKey(entry) === threadKey);
  if (!thread || thread.group) return [];
  return threads
    .filter((entry) => {
      const key = sidebarThreadKey(entry);
      return (
        key !== threadKey &&
        !withParentKeys.has(key) &&
        !entry.group &&
        entry.environmentId === thread.environmentId &&
        entry.projectId === thread.projectId
      );
    })
    .toSorted((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .slice(0, input.limit ?? 15);
}
