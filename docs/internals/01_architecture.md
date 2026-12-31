# Architecture

Run work on the environment that owns it, even when desktop bundles a local server.
Never redirect a settings write to another host. **All environments** edits currently
connected hosts once. Client preferences stay local.

## Durable intent and side effects

- Acknowledgement means [intent committed](../../apps/server/src/orchestration-v2/EventSink.ts).
  Commit events, projections, receipts and outbox together. Notify after commit.
  Keep I/O outside decisions except short local checks needed to accept a command.
- [Workers](../../apps/server/src/orchestration-v2/EffectWorker.ts) preserve per-thread ordering
  across lanes. A hung provider must not block Stop or cleanup. Retire lost-process effects on restart.
- The bounded log cannot rebuild projections. Preserve them and keep old events decodable across upgrades.
  [Step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) can remove steps and
  execution nodes silently. Persist lasting output in messages, attachments or `inline_work_output`.

## Turn completion and checkpoints

Provider duration and activity end with the provider turn. Until its checkpoint commits,
readers show capture pending and commands wait behind it. Keep checkpoints off the user's branch.
Reject unsupported conversation rollback before touching files. Only the server decides settlement.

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

Isolate potentially blocking native calls in workers or children with deadlines.
Load native modules dynamically in Electron main. Only launch-critical work belongs before the first window.
