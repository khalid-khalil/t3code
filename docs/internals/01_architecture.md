# Architecture

T3 Code keeps execution in the environment that owns the workspace. Web, desktop, and mobile
clients control it over authenticated RPC. A remote client must never substitute its own filesystem,
provider credentials, or machine state for the environment's. The desktop app bundles a server,
but its renderer follows the same boundary.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, terminals, Git, checkpoints, durable state,
  and project files.
- **Client runtime (`packages/client-runtime`).** Owns shared connection management and domain
  state across web, desktop, and mobile so reconnect and multi-environment behavior do not diverge.
  Clients supply platform services and UI. See [connection runtime](./09_connection-runtime.md) and
  [remote environments](./05_remote.md).
- **Contracts (`packages/contracts`).** The typed wire boundary between independently versioned
  clients and servers. Subscriptions send only the state a client needs. Authentication of a socket
  does not authorize every method on it; see [environment auth](./04_environment-auth.md).
- **Providers (`packages/provider-*`).** Provider-specific protocols and quirks stay behind an
  adapter. Orchestration and clients read capabilities, never provider names. See
  [providers](./03_providers.md).

## Settings ownership

Client preferences live in the current client; environment defaults and project overrides live on
their owning server. An unavailable settings target must never fall back to another environment.
**All environments** is an explicit bulk edit of currently connected servers, not a durable global
default or sync promise.

## Durable intent and side effects

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events without doing I/O.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that provider, checkpoint, or follow-up work finished. Never put external I/O in
command decisions or the database transaction. Effects tied to a lost provider process are retired
on recovery rather than replayed. Effects run in separate worker lanes by kind so a hung provider
call cannot hold up a Stop or cleanup, but one thread's effects still run in order across lanes.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

Projected steps (tool calls, their output, reasoning) are not permanent either. Where the Labs
setting `deleteOldToolCalls` is on,
[step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) deletes them in the
background, without an event: the text a person or a later provider needs is in the messages. A
feature must not depend on an old step or its output, and a reader must not treat a missing one as
an error. Output that has to last belongs in a message, an attachment, or a row flagged
`inline_work_output`. The same pass drops a finished step's execution node, because it repeats the
step's item, so follow a step to its attempt through the item.

## Turn completion and checkpoints

A provider turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run is `completed` when its provider turn ends; the turn-end checkpoint is captured afterwards as
an outbox effect, ordered behind the thread's earlier effects. Until that capture commits, readers treat the missing
checkpoint as pending, and command decisions still see the run as `waiting`, so steers, queued
turns, rollback and restore line up behind the capture.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the provider conversation: if the
provider cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

## Thread coordination

Coordination links an existing thread to one coordinating thread, apart from lineage on purpose:
nothing hides, settles or deletes threads by it, and it grants no access a thread lacks without
it (reads and sends keep their own checks). Trees are at most three levels (an overall
coordinator, section coordinators, their threads), may cross projects, and only listed threads
take part (never a subagent, side chat or workflow step). Forks and side chats do not inherit it,
and a move to another environment drops it. Every link records who made it (`setBy`). The sidebar's
"Show under…" is a separate, per-device display choice and never creates a link.

- **Apply and undo.** `thread.coordination.apply` changes up to 200 threads all or none. It is
  planned once before any lock, so a malformed change never holds one, then under the deletion lock
  and every named thread's lock, taken in one id order. Each change states the coordinator it
  expects; a concurrent edit refuses the whole command and lists every problem. The undo is the
  same change with expected and new swapped (`invertThreadCoordinationChanges`); the client keeps
  it, and it is refused once anything changed those threads since. An undo relinks with a new
  `setAt`. A change refused under the locks records a rejected receipt, so retries use a new
  command id; clients allocate one per attempt.
- **Older builds.** The link rides on `thread.tags-updated`, which every build decodes. Builds with
  the migration-history check (2026-12-12 on) refuse to start on a database that records migration
  150, so they cannot touch it. V2 builds before that check only warn about the unknown migration,
  then run and rewrite thread rows without the field. For those, the link is also kept in
  `orchestration_v2_thread_coordination`, which they never touch. The projector records each row
  write that carries the field (a link, or an explicit null unlink) and puts the record back into a
  row written without it, and startup restores rows such a build rewrote. Compare-and-set and
  discovery read the record, so a stripped row never reads as uncoordinated. No record row means
  never linked; a null one means unlinked, and is never refilled.
- **Work and results.** `CoordinationWorkService` keeps assignments in their own table, keyed by a
  caller-chosen id, so every step retries without repeating. Work and results travel as
  `message.dispatch` with `queue_after_active` and ids derived from the assignment: a busy thread
  is never interrupted, and a retry replays the receipt instead of sending twice. A coordinator
  gets results as a turn only with its `wakeOnResult` setting on (default off); otherwise they wait
  in the panel and `t3_coordination_results`. Startup finishes runs that ended while the server was
  down and delivers only to coordinators that wake. `migrate-dev-db` and `transfer-home` clear the settings
  table and cancel work never sent, so a copied database neither wakes a thread nor starts work.
- **Agent policy.** Agents read links, assign work to threads directly under them and read
  results. They create a link only by launching a thread with `coordinate: true` (it goes under the
  caller) and remove only links where they are the coordinator or the child. Anything else is the
  user's to do, from Thread details or "Coordinate under…".
- **Limits.** While a pre-check build runs, its clients do not see links, and threads it deletes
  keep record rows (discovery and restore skip deleted threads; thread ids are never reused). A
  deleted coordinator leaves its threads showing "Coordinator deleted" until they are removed from
  coordination. The startup restore writes rows outside a command and sends no shell update, so
  clients see restored links after they reconnect. The sidebar indents one level and only within
  a project: a thread with its own coordinated threads stays in place with them under it.

## Desktop process isolation

Native modules never load on the Electron main process startup path. Native capabilities that can
crash or stall (such as accessibility or window-capture helpers) run in isolated child processes or
workers with deadlines, never as top-level imports in main.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
