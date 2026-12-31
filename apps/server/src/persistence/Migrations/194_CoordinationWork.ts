import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Who made each link. Null on links that predate provenance, which read as the user's.
  // Fork databases recorded this migration as 149, 151, 153, 175, 183, then 192, before upstream took those ids; skip
  // what exists.
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('orchestration_v2_thread_coordination')
  `;
  const existing = new Set(columns.map(({ name }) => name));
  if (!existing.has("set_by_actor")) {
    yield* sql`ALTER TABLE orchestration_v2_thread_coordination ADD COLUMN set_by_actor TEXT`;
  }
  if (!existing.has("set_by_thread_id")) {
    yield* sql`ALTER TABLE orchestration_v2_thread_coordination ADD COLUMN set_by_thread_id TEXT`;
  }

  // Work a coordinator sent to a coordinated thread, and the result it got back. The id comes from
  // the caller, so a retried request finds its row instead of assigning twice.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_coordination_assignments (
      assignment_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL,
      instructions TEXT NOT NULL,
      status TEXT NOT NULL,
      created_by_actor TEXT NOT NULL,
      created_by_thread_id TEXT,
      child_message_id TEXT NOT NULL,
      child_run_id TEXT,
      result_text TEXT,
      result_truncated INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      delivered_at TEXT,
      acknowledged_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_coordination_assignments_coordinator
    ON orchestration_v2_coordination_assignments (coordinator_thread_id, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_coordination_assignments_child
    ON orchestration_v2_coordination_assignments (child_thread_id, created_at)
  `;
  // Finding the assignment a finished run belongs to, the work still open after a restart, and the
  // results still owed. Recovery repeats each predicate exactly so SQLite can use these.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_coordination_assignments_message
    ON orchestration_v2_coordination_assignments (child_message_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_coordination_assignments_open
    ON orchestration_v2_coordination_assignments (status)
    WHERE status IN ('queued', 'running')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_coordination_assignments_owed
    ON orchestration_v2_coordination_assignments (completed_at)
    WHERE completed_at IS NOT NULL AND delivered_at IS NULL
  `;

  // A missing row means the defaults: results wait to be read and never wake the coordinator.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_coordination_settings (
      coordinator_thread_id TEXT PRIMARY KEY,
      wake_on_result INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;
});
