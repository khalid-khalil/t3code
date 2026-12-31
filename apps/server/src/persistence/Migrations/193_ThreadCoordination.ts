import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The durable coordination record. Builds that predate it neither read nor write this table, so
  // it survives their rewrites of thread rows; see withRecordedCoordination in ProjectionStore.
  // A null coordinator records an explicit unlink, which a missing row does not.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_thread_coordination (
      thread_id TEXT PRIMARY KEY,
      coordinator_thread_id TEXT,
      set_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_thread_coordination_coordinator
    ON orchestration_v2_thread_coordination (coordinator_thread_id)
    WHERE coordinator_thread_id IS NOT NULL
  `;
  yield* sql`
    INSERT INTO orchestration_v2_thread_coordination (thread_id, coordinator_thread_id, set_at)
    SELECT
      thread_id,
      json_extract(payload_json, '$.coordination.coordinatorThreadId'),
      json_extract(payload_json, '$.coordination.setAt')
    FROM orchestration_v2_projection_threads
    WHERE json_valid(payload_json)
      AND json_type(payload_json, '$.coordination') IS NOT NULL
    ON CONFLICT (thread_id) DO NOTHING
  `;
});
