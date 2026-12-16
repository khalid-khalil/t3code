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
 * Moves each thread under its first candidate parent in the same list, environment and project,
 * unless either is in a thread group. A thread with children in the list keeps its place, which
 * caps depth at 1 and stops cycles. `withParentKeys`: threads with a parent in the list, nested or
 * not. `parentKeys`: threads with children in the list.
 */
export function nestSidebarThreads<T extends NestableThread>(
  threads: readonly T[],
  displayParents: SidebarDisplayParents,
): {
  readonly threads: readonly T[];
  readonly parentByKey: ReadonlyMap<string, string>;
  readonly withParentKeys: ReadonlySet<string>;
  readonly parentKeys: ReadonlySet<string>;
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
  const parents = new Set<T>();
  for (const thread of threads) {
    const parent = parentOf(thread);
    if (parent !== null) parents.add(parent);
  }
  for (const thread of threads) {
    const parent = parentOf(thread);
    if (parent !== null) withParentKeys.add(keyFor(thread));
    // One level: a thread with children of its own stays in place so its group stays together.
    if (parent === null || parents.has(thread)) continue;
    const children = childrenByParent.get(parent);
    if (children) children.push(thread);
    else childrenByParent.set(parent, [thread]);
    parentByKey.set(keyFor(thread), keyFor(parent));
  }
  const parentKeys = new Set([...parents].map(keyFor));
  if (parentByKey.size === 0) return { threads, parentByKey, withParentKeys, parentKeys };
  const ordered: T[] = [];
  for (const thread of threads) {
    if (parentByKey.has(keyFor(thread))) continue;
    ordered.push(thread, ...(childrenByParent.get(thread) ?? []));
  }
  return { threads: ordered, parentByKey, withParentKeys, parentKeys };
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
 * The threads "Show under…" offers: others in the thread's list, environment and project, newest
 * first. A thread with children keeps its place and gets none. A target needs no parent in the
 * list, or children of its own, so it stays in place and is never pulled out from its coordinator.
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
  const { withParentKeys, parentKeys } = nestSidebarThreads(threads, input.displayParents);
  const thread = threads.find((entry) => sidebarThreadKey(entry) === threadKey);
  if (!thread || thread.group || parentKeys.has(threadKey)) return [];
  return threads
    .filter((entry) => {
      const key = sidebarThreadKey(entry);
      return (
        key !== threadKey &&
        (!withParentKeys.has(key) || parentKeys.has(key)) &&
        !entry.group &&
        entry.environmentId === thread.environmentId &&
        entry.projectId === thread.projectId
      );
    })
    .toSorted((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .slice(0, input.limit ?? 15);
}

/**
 * What a row shows about its relations. A real coordination link is stored on the server and
 * shown with a glyph; a placement is this device's display choice and only indents the row.
 */
export interface SidebarRowRelation {
  /** The thread has a coordinator. `coordinatorTitle` is null when the shell list lacks it. */
  readonly coordinated: boolean;
  readonly coordinatorTitle: string | null;
  /** Threads in the shell list that this one coordinates. */
  readonly coordinatesCount: number;
  /** Set when this device's choice, not a real link, put the row under that thread. */
  readonly placedUnderTitle: string | null;
}

/**
 * Derives relations from shells already in memory. Only threads with a relation get an entry,
 * so rows without one cost nothing. `displayParentByKey` names the rows actually nested.
 */
export function deriveSidebarRowRelations(input: {
  readonly threads: ReadonlyArray<NestableThread & Pick<EnvironmentThreadShell, "title">>;
  readonly displayParents: SidebarDisplayParents;
  readonly displayParentByKey: ReadonlyMap<string, string>;
}): ReadonlyMap<string, SidebarRowRelation> {
  const { threads, displayParents, displayParentByKey } = input;
  const titleByKey = new Map<string, string>();
  for (const thread of threads) titleByKey.set(sidebarThreadKey(thread), thread.title);
  const counts = new Map<string, number>();
  for (const thread of threads) {
    const coordinatorId = thread.coordination?.coordinatorThreadId;
    if (coordinatorId === undefined) continue;
    const coordinatorKey = scopedThreadKey(scopeThreadRef(thread.environmentId, coordinatorId));
    counts.set(coordinatorKey, (counts.get(coordinatorKey) ?? 0) + 1);
  }
  const relations = new Map<string, SidebarRowRelation>();
  for (const thread of threads) {
    const key = sidebarThreadKey(thread);
    const coordinatorId = thread.coordination?.coordinatorThreadId;
    const coordinatorKey =
      coordinatorId === undefined
        ? null
        : scopedThreadKey(scopeThreadRef(thread.environmentId, coordinatorId));
    const parentKey = displayParentByKey.get(key);
    const placedByChoice =
      parentKey !== undefined && displayParents[key] === parentKey && parentKey !== coordinatorKey;
    const coordinatesCount = counts.get(key) ?? 0;
    if (coordinatorKey === null && coordinatesCount === 0 && !placedByChoice) continue;
    relations.set(key, {
      coordinated: coordinatorKey !== null,
      coordinatorTitle: coordinatorKey === null ? null : (titleByKey.get(coordinatorKey) ?? null),
      coordinatesCount,
      placedUnderTitle: placedByChoice ? (titleByKey.get(parentKey) ?? null) : null,
    });
  }
  return relations;
}
