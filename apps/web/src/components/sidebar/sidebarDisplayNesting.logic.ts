import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { THREAD_COORDINATION_MAX_DEPTH } from "@t3tools/contracts/orchestrationV2";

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
 * Drops the links the sidebar cannot draw, so what is left is a forest of at most
 * `THREAD_COORDINATION_MAX_DEPTH` levels: threads in a cycle all go to top level, and a thread one
 * level too deep starts a new family there, with its own threads under it.
 */
function dropUndrawableLinks(parentByKey: Map<string, string>) {
  const levels = new Map<string, number>();
  for (const start of parentByKey.keys()) {
    const path: string[] = [];
    const onPath = new Set<string>();
    let key: string | undefined = start;
    while (key !== undefined && !levels.has(key) && !onPath.has(key)) {
      path.push(key);
      onPath.add(key);
      key = parentByKey.get(key);
    }
    if (key !== undefined && onPath.has(key)) {
      for (const member of path.splice(path.indexOf(key))) {
        parentByKey.delete(member);
        levels.set(member, 1);
      }
    }
    for (const child of path.toReversed()) {
      const parent = parentByKey.get(child);
      const level = parent === undefined ? 1 : (levels.get(parent) ?? 1) + 1;
      const tooDeep = level > THREAD_COORDINATION_MAX_DEPTH;
      if (tooDeep) parentByKey.delete(child);
      levels.set(child, tooDeep ? 1 : level);
    }
  }
}

/** Each thread followed by its children, siblings in the order `threads` lists them. */
function inFamilyOrder<T extends NestableThread>(
  threads: readonly T[],
  parentByKey: ReadonlyMap<string, string>,
): readonly T[] {
  if (parentByKey.size === 0) return threads;
  const childrenByParent = new Map<string, T[]>();
  const roots: T[] = [];
  for (const thread of threads) {
    const parent = parentByKey.get(sidebarThreadKey(thread));
    if (parent === undefined) {
      roots.push(thread);
      continue;
    }
    const siblings = childrenByParent.get(parent);
    if (siblings) siblings.push(thread);
    else childrenByParent.set(parent, [thread]);
  }
  const ordered: T[] = [];
  const add = (thread: T) => {
    ordered.push(thread);
    childrenByParent.get(sidebarThreadKey(thread))?.forEach(add);
  };
  roots.forEach(add);
  return ordered;
}

/**
 * Moves each thread under its first candidate parent in the same list, environment and project,
 * unless either is in a thread group. Every thread is listed exactly once, whatever the links say;
 * see `dropUndrawableLinks` for the ones that cannot be drawn.
 */
export function nestSidebarThreads<T extends NestableThread>(
  threads: readonly T[],
  displayParents: SidebarDisplayParents,
): NestedSidebarThreads<T> {
  const byKey = new Map(threads.map((thread) => [sidebarThreadKey(thread), thread]));
  const parentByKey = new Map<string, string>();
  for (const [key, thread] of byKey) {
    if (thread.group) continue;
    const parentKey = sidebarDisplayParentCandidates(thread, key, displayParents).find(
      (candidate) => {
        const parent = byKey.get(candidate);
        return (
          parent !== undefined &&
          parent !== thread &&
          !parent.group &&
          parent.environmentId === thread.environmentId &&
          parent.projectId === thread.projectId
        );
      },
    );
    if (parentKey !== undefined) parentByKey.set(key, parentKey);
  }
  dropUndrawableLinks(parentByKey);
  return { threads: inFamilyOrder(threads, parentByKey), parentByKey };
}

export interface NestedSidebarThreads<T> {
  readonly threads: readonly T[];
  readonly parentByKey: ReadonlyMap<string, string>;
}

/** How many rows a row is nested under, 0 at top level. */
export function sidebarRowDepth(key: string, parentByKey: ReadonlyMap<string, string>): number {
  let depth = 0;
  for (let parent = parentByKey.get(key); parent !== undefined; parent = parentByKey.get(parent)) {
    depth += 1;
  }
  return depth;
}

/** A row with nested rows. `hiddenThreads` has every descendant a folded row hides. */
export interface SidebarRowFold<T> {
  readonly folded: boolean;
  readonly hiddenThreads: readonly T[];
}

/**
 * The rows to draw for `listed`, some or all of a section's nested threads, once the parents in
 * `foldedKeys` hide their descendants. The open thread, `keepKey`, stays under the folded row, so
 * the user can see where they are. A row with an unlisted parent goes under its nearest listed
 * ancestor.
 */
export function foldSidebarThreads<T extends NestableThread>(input: {
  readonly section: NestedSidebarThreads<T>;
  readonly listed: readonly T[];
  readonly foldedKeys: ReadonlySet<string>;
  readonly keepKey: string | null;
}): NestedSidebarThreads<T> & { readonly folds: ReadonlyMap<string, SidebarRowFold<T>> } {
  const { section, listed, foldedKeys, keepKey } = input;
  const folds = new Map<string, { readonly folded: boolean; readonly hiddenThreads: T[] }>();
  if (section.parentByKey.size === 0) {
    return { threads: listed, parentByKey: section.parentByKey, folds };
  }
  const listedKeys = new Set(listed.map(sidebarThreadKey));
  const parentByKey = new Map<string, string>();
  const hiddenKeys = new Set<string>();
  for (const thread of section.threads) {
    const key = sidebarThreadKey(thread);
    let nearest: string | undefined;
    let foldedUnder: string | undefined;
    for (
      let parent = section.parentByKey.get(key);
      parent !== undefined;
      parent = section.parentByKey.get(parent)
    ) {
      if (!listedKeys.has(parent)) continue;
      nearest ??= parent;
      if (foldedKeys.has(parent)) foldedUnder = parent;
    }
    if (foldedUnder !== undefined) {
      const fold = folds.get(foldedUnder) ?? { folded: true, hiddenThreads: [] };
      folds.set(foldedUnder, fold);
      if (key === keepKey && listedKeys.has(key)) {
        parentByKey.set(key, foldedUnder);
      } else {
        fold.hiddenThreads.push(thread);
        hiddenKeys.add(key);
      }
    } else if (nearest !== undefined && listedKeys.has(key)) {
      parentByKey.set(key, nearest);
      if (!folds.has(nearest)) folds.set(nearest, { folded: false, hiddenThreads: [] });
    }
  }
  const shown =
    hiddenKeys.size === 0
      ? listed
      : listed.filter((thread) => !hiddenKeys.has(sidebarThreadKey(thread)));
  return { threads: inFamilyOrder(shown, parentByKey), parentByKey, folds };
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
 * first. A target needs room below it for the thread and everything nested under it, and is never
 * one of those nested threads.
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
  const { parentByKey } = nestSidebarThreads(threads, input.displayParents);
  const thread = threads.find((entry) => sidebarThreadKey(entry) === threadKey);
  if (!thread || thread.group) return [];
  const descendants = new Set<string>();
  let levelsBelow = 0;
  for (const key of parentByKey.keys()) {
    let level = 0;
    for (let at: string | undefined = key; at !== undefined; at = parentByKey.get(at)) {
      if (at === threadKey && level > 0) {
        descendants.add(key);
        levelsBelow = Math.max(levelsBelow, level);
        break;
      }
      level += 1;
    }
  }
  return threads
    .filter((entry) => {
      const key = sidebarThreadKey(entry);
      return (
        key !== threadKey &&
        !descendants.has(key) &&
        !entry.group &&
        entry.environmentId === thread.environmentId &&
        entry.projectId === thread.projectId &&
        sidebarRowDepth(key, parentByKey) + 2 + levelsBelow <= THREAD_COORDINATION_MAX_DEPTH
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
