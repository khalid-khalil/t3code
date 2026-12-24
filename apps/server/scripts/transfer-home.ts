#!/usr/bin/env node
// A maintenance script: it copies whole directory trees and hashes them synchronously.
// oxlint-disable effecttsgo/node-builtin-import

/**
 * Full transfer of one T3 home's state (for example Beta) into another (for example Dev), so the
 * transferred threads stay complete, continuable sessions. Nothing here touches a path that is
 * not passed in. The target is backed up first, the source is only read through a private copy,
 * and everything a server would start by itself on first boot is neutralized or deferred.
 */

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { rebuildMessageSearch } from "../src/orchestration-v2/messageSearchIndex.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import { RECOVERY_KINDS, cancelUnsentCoordinationWork, ensureNotInUse } from "./migrate-dev-db.ts";

const DATABASE_FILE = "statev2.sqlite";
const MANIFEST_FILE = "transfer-manifest.json";
const BACKUP_META_FILE = "backup.json";
const SIDECAR_TABLE = "transfer_deferred_automation";
const MANIFEST_VERSION = 1;

export class TransferHomeError extends Schema.TaggedError<TransferHomeError>()(
  "TransferHomeError",
  {
    reason: Schema.Literals([
      "usage",
      "source-missing",
      "same-home",
      "overlapping-homes",
      "live-default-target",
      "source-in-use",
      "target-in-use",
      "source-has-running-run",
      "source-newer-than-build",
      "residual-startup-work",
      "backup-failed",
      "verification-failed",
      "install-failed",
      "rollback-failed",
      "io",
    ]),
    detail: Schema.String,
    runIds: Schema.optional(Schema.Array(Schema.String)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `transfer-home refused (${this.reason}): ${this.detail}`;
  }
}

export interface TransferHomeInput {
  readonly sourceHome: string;
  readonly targetHome: string;
  readonly backupDir?: string | undefined;
  readonly dryRun?: boolean | undefined;
  /**
   * Re-import thread families that exist only in the target's previous database. Risks: their
   * events get new sequence numbers, their earlier deferrals are not carried, and a thread whose
   * ids clash with the source's keeps the source's.
   */
  readonly keepTargetOnlyThreads?: boolean | undefined;
  /** Proceed when the source still lists open runs; they are interrupted in the copy. */
  readonly allowOpenRuns?: boolean | undefined;
  /** Proceed when a startup recovery kind would still find work after neutralization. */
  readonly allowResidualRecovery?: boolean | undefined;
}

export interface TransferHomeOptions {
  /** Test override for the live default home (`~/.t3`) that writes must never target. */
  readonly sharedHome?: string | undefined;
}

type TableDigests = Record<string, { readonly rows: number; readonly sha256: string }>;

export interface TransferManifest {
  readonly formatVersion: number;
  readonly sourceStateDir: string;
  readonly targetStateDir: string;
  readonly sourceMigrationHead: number | null;
  readonly migrationHead: number | null;
  readonly options: {
    readonly keepTargetOnlyThreads: boolean;
    readonly allowOpenRuns: boolean;
    readonly allowResidualRecovery: boolean;
  };
  readonly tables: TableDigests;
  readonly databaseSha256: string;
  readonly neutralized: Record<string, number>;
  readonly cleared: Record<string, number>;
  readonly deferredAutomation: Record<string, number>;
  readonly keptTargetOnlyThreads: ReadonlyArray<string>;
  readonly informational: {
    readonly failedLatestRunThreads: number;
    readonly openCoordinationAssignments: number;
    readonly providerInstanceIds: ReadonlyArray<string>;
  };
  readonly attachments: { readonly files: number; readonly bytes: number; readonly sha256: string };
  readonly settings: {
    readonly merged: boolean;
    readonly keys: ReadonlyArray<string>;
    readonly autoResumeLimitedThreadsForcedOff: boolean;
  };
  readonly copiedFiles: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  /** Everything that legitimately differs between two runs on the same inputs. */
  readonly run: {
    readonly createdAt: string;
    readonly dryRun: boolean;
    readonly previousTargetMigrationHead: number | null;
    readonly backupPath: string | null;
  };
}

export interface TransferHomeResult {
  readonly manifest: TransferManifest;
  readonly manifestPath: string | undefined;
  readonly backupPath: string | undefined;
}

const attempt = <A>(
  reason: TransferHomeError["reason"],
  detail: string,
  run: () => A,
): Effect.Effect<A, TransferHomeError> =>
  Effect.try({ try: run, catch: (cause) => new TransferHomeError({ reason, detail, cause }) });

const exists = (file: string): boolean => NodeFS.existsSync(file);

const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const sha256File = (file: string): string => {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const read = NodeFS.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
};

const sha256Text = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");

/** Relative path to `d`, `l:<target>` or `f:<size>:<sha256>` for every entry under `root`. */
export const hashTree = (root: string): Record<string, string> => {
  const entries: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of NodeFS.readdirSync(dir).toSorted()) {
      const full = NodePath.join(dir, name);
      const relative = NodePath.relative(root, full);
      const info = NodeFS.lstatSync(full);
      if (info.isSymbolicLink()) {
        entries[relative] = `l:${NodeFS.readlinkSync(full)}`;
      } else if (info.isDirectory()) {
        entries[relative] = "d";
        walk(full);
      } else if (info.isFile()) {
        entries[relative] = `f:${info.size}:${sha256File(full)}`;
      }
    }
  };
  if (exists(root)) walk(root);
  return entries;
};

const digestOfTree = (tree: Record<string, string>): string =>
  sha256Text(JSON.stringify(Object.entries(tree).toSorted(([a], [b]) => (a < b ? -1 : 1))));

const writeFileAtomic = (file: string, contents: string | Buffer, mode = 0o600): void => {
  const temporary = `${file}.transfer-tmp`;
  NodeFS.writeFileSync(temporary, contents, { mode });
  NodeFS.renameSync(temporary, file);
};

const comparablePath = (value: string): string => {
  const resolved = (() => {
    try {
      return NodeFS.realpathSync.native(value);
    } catch {
      try {
        return NodePath.join(
          NodeFS.realpathSync.native(NodePath.dirname(value)),
          NodePath.basename(value),
        );
      } catch {
        return NodePath.resolve(value);
      }
    }
  })();
  return resolved;
};

const sameFileIdentity = (a: string, b: string): boolean => {
  try {
    const left = NodeFS.statSync(a);
    const right = NodeFS.statSync(b);
    return left.ino === right.ino && left.dev === right.dev;
  } catch {
    return false;
  }
};

const isInside = (parent: string, child: string): boolean => {
  const relative = NodePath.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

const findStateDir = (home: string): string | undefined =>
  [home, NodePath.join(home, "userdata"), NodePath.join(home, "dev")].find((dir) =>
    exists(NodePath.join(dir, DATABASE_FILE)),
  );

// A home without a database is itself the state directory, unless it already holds `userdata`.
const defaultTargetStateDir = (home: string): string =>
  exists(NodePath.join(home, "userdata")) ? NodePath.join(home, "userdata") : home;

const withDatabase = <A, E, R>(
  file: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: file })));

/** Copies the database with its WAL into `work`, then compacts the copy into `out`. */
const vacuumCopy = (database: string, work: string, out: string) =>
  attempt("io", `copying ${database}`, () => {
    const staging = NodeFS.mkdtempSync(NodePath.join(work, "copy-"));
    const staged = NodePath.join(staging, DATABASE_FILE);
    for (const suffix of ["", "-wal", "-shm"]) {
      if (exists(`${database}${suffix}`))
        NodeFS.copyFileSync(`${database}${suffix}`, `${staged}${suffix}`);
    }
    const handle = new NodeSqlite.DatabaseSync(staged);
    try {
      handle.exec(`VACUUM INTO ${sqlLiteral(out)}`);
    } finally {
      handle.close();
    }
    NodeFS.rmSync(staging, { recursive: true, force: true });
  });

const readMigrationHead = (file: string): number | null => {
  const handle = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const table = handle
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE name = 'effect_sql_migrations'")
      .get();
    if (table === undefined) return null;
    const row = handle.prepare("SELECT MAX(migration_id) AS head FROM effect_sql_migrations").get();
    return row?.head === null || row?.head === undefined ? null : Number(row.head);
  } finally {
    handle.close();
  }
};

const readRows = <Row>(file: string, query: string): ReadonlyArray<Row> => {
  const handle = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    return handle.prepare(query).all() as unknown as ReadonlyArray<Row>;
  } catch {
    return [];
  } finally {
    handle.close();
  }
};

const OPEN_RUN_STATUSES = `('preparing','queued','starting','running','waiting')`;

const openRunIds = (file: string): ReadonlyArray<string> =>
  readRows<{ run_id: string }>(
    file,
    `SELECT run_id FROM orchestration_v2_projection_runs WHERE status IN ${OPEN_RUN_STATUSES} ORDER BY run_id`,
  ).map((row) => row.run_id);

const jsonReplacer = (_key: string, value: unknown): unknown =>
  typeof value === "bigint"
    ? value.toString()
    : value instanceof Uint8Array
      ? Buffer.from(value).toString("hex")
      : value;

/** Row counts and a content hash per table, ordered so equal content hashes equal. */
export const tableDigests = (file: string): TableDigests => {
  const handle = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const tables = handle
      .prepare(
        `SELECT name, wr FROM pragma_table_list
         WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as unknown as ReadonlyArray<{ name: string; wr: number }>;
    const digests: TableDigests = {};
    for (const { name, wr } of tables) {
      const columns = handle
        .prepare(`SELECT name, pk FROM pragma_table_info(${sqlLiteral(name)}) ORDER BY cid`)
        .all() as unknown as ReadonlyArray<{ name: string; pk: number }>;
      const selected =
        // The applied-at stamp differs between runs; the identity of each migration does not.
        name === "effect_sql_migrations"
          ? ["migration_id", "name"]
          : columns.map((column) => column.name);
      const keys = columns
        .filter((column) => column.pk > 0)
        .toSorted((a, b) => a.pk - b.pk)
        .map((column) => `"${column.name}"`);
      const order = wr === 1 ? (keys.length > 0 ? keys.join(", ") : "1") : "rowid";
      const statement = handle.prepare(
        `SELECT ${selected.map((column) => `"${column}"`).join(", ")} FROM "${name}" ORDER BY ${order}`,
      );
      statement.setReadBigInts(true);
      const hash = NodeCrypto.createHash("sha256");
      let rows = 0;
      for (const row of statement.iterate()) {
        hash.update(JSON.stringify(Object.values(row), jsonReplacer));
        hash.update("\n");
        rows += 1;
      }
      digests[name] = { rows, sha256: hash.digest("hex") };
    }
    return digests;
  } finally {
    handle.close();
  }
};

const migrateFile = Effect.fn("migrateFile")(
  function* (_file: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA foreign_keys = ON").unprepared;
    return yield* runMigrations();
  },
  (effect, file) => withDatabase(file, effect),
);

const q = sqlLiteral;

interface NeutralizationStep {
  readonly name: string;
  readonly table: string;
  readonly where: string;
  readonly set: string;
}

const neutralizationSteps = (cutoff: string): ReadonlyArray<NeutralizationStep> => {
  const at = q(cutoff);
  const interrupt = (status: string) =>
    `status = '${status}', payload_json = json_set(payload_json, '$.status', '${status}')`;
  return [
    {
      name: "runsInterrupted",
      table: "orchestration_v2_projection_runs",
      where: `status IN ${OPEN_RUN_STATUSES}`,
      set: `status = 'interrupted', completed_at = COALESCE(completed_at, ${at}),
        payload_json = json_set(payload_json, '$.status', 'interrupted',
          '$.completedAt', COALESCE(payload_json ->> '$.completedAt', ${at}))`,
    },
    {
      name: "runDeliveriesCleared",
      table: "orchestration_v2_projection_runs",
      where: `json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'`,
      set: `payload_json = json_set(payload_json, '$.delegatedCompletion.delivery', NULL)`,
    },
    {
      name: "runAttemptsInterrupted",
      table: "orchestration_v2_projection_run_attempts",
      where: `status IN ('pending','running')`,
      set: `status = 'interrupted', payload_json = json_set(payload_json, '$.status', 'interrupted',
        '$.completedAt', COALESCE(payload_json ->> '$.completedAt', ${at}))`,
    },
    {
      name: "nodesInterrupted",
      table: "orchestration_v2_projection_nodes",
      where: `status IN ('pending','starting','running','waiting')`,
      set: `status = 'interrupted', completed_at = COALESCE(completed_at, ${at}),
        payload_json = json_set(payload_json, '$.status', 'interrupted',
          '$.completedAt', COALESCE(payload_json ->> '$.completedAt', ${at}))`,
    },
    {
      name: "turnItemsInterrupted",
      table: "orchestration_v2_projection_turn_items",
      where: `status IN ('pending','running','waiting')`,
      set: interrupt("interrupted"),
    },
    {
      name: "providerTurnsInterrupted",
      table: "orchestration_v2_projection_provider_turns",
      where: `status IN ('pending','running')`,
      set: `status = 'interrupted', completed_at = COALESCE(completed_at, ${at}),
        payload_json = json_set(payload_json, '$.status', 'interrupted',
          '$.completedAt', COALESCE(payload_json ->> '$.completedAt', ${at}))`,
    },
    {
      name: "runtimeRequestsCancelled",
      table: "orchestration_v2_projection_runtime_requests",
      where: `status = 'pending'`,
      set: `status = 'cancelled', resolved_at = COALESCE(resolved_at, ${at}),
        payload_json = json_set(payload_json, '$.status', 'cancelled')`,
    },
    {
      name: "subagentsInterrupted",
      table: "orchestration_v2_projection_subagents",
      where: `status IN ('pending','running','waiting')`,
      set: `status = 'interrupted', completed_at = COALESCE(completed_at, ${at}),
        payload_json = json_set(payload_json, '$.status', 'interrupted')`,
    },
    {
      name: "providerSessionsStopped",
      table: "orchestration_v2_projection_provider_sessions",
      where: `status <> 'stopped'`,
      set: interrupt("stopped"),
    },
    {
      name: "providerThreadsIdled",
      table: "orchestration_v2_projection_provider_threads",
      where: `status = 'active' OR COALESCE(json_array_length(payload_json, '$.pendingBackgroundTasks'), 0) > 0`,
      set: `status = CASE WHEN status = 'active' THEN 'idle' ELSE status END,
        payload_json = json_set(payload_json,
          '$.status', CASE WHEN status = 'active' THEN 'idle' ELSE status END,
          '$.pendingBackgroundTasks', json('[]'))`,
    },
    {
      name: "threadLimitRecoveryCleared",
      table: "orchestration_v2_projection_threads",
      where: `json_extract(payload_json, '$.limitRecovery') IS NOT NULL`,
      set: `payload_json = json_remove(payload_json, '$.limitRecovery')`,
    },
    {
      name: "threadTitleRegenerationCleared",
      table: "orchestration_v2_projection_threads",
      where: `json_extract(payload_json, '$.titleRegeneration') IS NOT NULL`,
      set: `payload_json = json_remove(payload_json, '$.titleRegeneration')`,
    },
    {
      name: "pullRequestWatchesStripped",
      table: "orchestration_v2_projection_threads",
      where: `EXISTS (SELECT 1 FROM json_each(payload_json, '$.pullRequests') AS link
        WHERE json_extract(link.value, '$.watch') IS NOT NULL)`,
      set: `payload_json = json_set(payload_json, '$.pullRequests', json((
        SELECT json_group_array(json_remove(link.value, '$.watch') ORDER BY link.key)
        FROM json_each(payload_json, '$.pullRequests') AS link)))`,
    },
    {
      name: "projectSettleScriptsStripped",
      table: "projection_projects",
      where: `EXISTS (SELECT 1 FROM json_each(scripts_json) AS script
        WHERE json_extract(script.value, '$.runOnSettle') IS NOT NULL)`,
      set: `scripts_json = (
        SELECT json_group_array(json_remove(script.value, '$.runOnSettle') ORDER BY script.key)
        FROM json_each(scripts_json) AS script)`,
    },
    {
      name: "scheduledTasksDisabled",
      table: "scheduled_tasks",
      where: `enabled <> 0`,
      set: `enabled = 0`,
    },
    {
      name: "workflowRunsStopped",
      table: "workflow_runs",
      where: `status IN ('running','waiting')`,
      set: `status = 'stopped', ended_at = COALESCE(ended_at, ${at})`,
    },
    {
      name: "workflowStepsFailed",
      table: "workflow_steps",
      where: `status = 'running'`,
      set: `status = 'failed', ended_at = COALESCE(ended_at, ${at})`,
    },
  ];
};

// Each insert copies what a later, explicit re-enable needs before the live column is cleared.
const SIDECAR_CAPTURES: ReadonlyArray<{ readonly kind: string; readonly select: string }> = [
  {
    kind: "pull-request-watch",
    select: `SELECT t.thread_id || '#' || link.key,
        json_object('threadId', t.thread_id, 'url', link.value ->> '$.url', 'watch', link.value -> '$.watch')
      FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.pullRequests') link
      WHERE json_extract(link.value, '$.watch') IS NOT NULL`,
  },
  {
    kind: "project-run-on-settle",
    select: `SELECT p.project_id || '#' || (script.value ->> '$.id'),
        json_object('projectId', p.project_id, 'scriptId', script.value ->> '$.id',
          'runOnSettle', script.value -> '$.runOnSettle')
      FROM projection_projects p, json_each(p.scripts_json) script
      WHERE json_extract(script.value, '$.runOnSettle') IS NOT NULL`,
  },
  {
    kind: "coordination-settings",
    select: `SELECT coordinator_thread_id,
        json_object('coordinatorThreadId', coordinator_thread_id, 'wakeOnResult', wake_on_result,
          'updatedAt', updated_at)
      FROM orchestration_v2_coordination_settings`,
  },
  {
    kind: "scheduled-task-enabled",
    select: `SELECT task_id, json_object('taskId', task_id, 'enabled', enabled)
      FROM scheduled_tasks WHERE enabled <> 0`,
  },
  {
    kind: "pending-settle-script",
    select: `SELECT thread_id, json_object('threadId', thread_id, 'settledAt', settled_at)
      FROM pending_settle_scripts`,
  },
  {
    kind: "thread-limit-recovery",
    select: `SELECT thread_id,
        json_object('threadId', thread_id, 'limitRecovery', payload_json -> '$.limitRecovery')
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.limitRecovery') IS NOT NULL`,
  },
  {
    kind: "workflow-trigger",
    select: `SELECT trigger_id, json_object('triggerId', trigger_id, 'nextAt', next_at)
      FROM workflow_triggers`,
  },
];

// Rows with nothing worth re-enabling: queued work and per-session records start fresh.
const STATIC_CLEARED_TABLES: ReadonlyArray<string> = [
  "orchestration_v2_coordination_settings",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_thread_launch_workflows",
  "orchestration_command_receipts",
  "orchestration_v2_command_receipts",
  "provider_session_runtime",
  "peer_environment_links",
  "scheduled_task_webhook_pending",
  "pending_settle_scripts",
  "workflow_hooks",
  "workflow_triggers",
];

interface NeutralizationReport {
  readonly neutralized: Record<string, number>;
  readonly cleared: Record<string, number>;
  readonly deferredAutomation: Record<string, number>;
}

/** Neutralizes a migrated copy in place. `cutoff` stamps interrupted work deterministically. */
const neutralizeDatabase = Effect.fn("neutralizeDatabase")(
  function* (_file: string) {
    const sql = yield* SqlClient.SqlClient;
    // Startup would send queued work that never went out; in a copy that starts a real turn.
    yield* cancelUnsentCoordinationWork(sql);
    const [latest] = yield* sql<{ cutoff: string | null }>`
        SELECT MAX(updated_at) AS cutoff FROM orchestration_v2_projection_threads`;
    const cutoff = latest?.cutoff ?? "1970-01-01T00:00:00.000Z";
    const countOf = (text: string) =>
      sql.unsafe<{ n: number }>(text).pipe(Effect.map((rows) => Number(rows[0]?.n ?? 0)));

    const authTables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'auth\\_%' ESCAPE '\\'`;
    const cleared = [...STATIC_CLEARED_TABLES, ...authTables.map((table) => table.name)];

    const neutralized: Record<string, number> = {};
    const clearedCounts: Record<string, number> = {};
    const deferred: Record<string, number> = {};

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql.unsafe(`DROP TABLE IF EXISTS ${SIDECAR_TABLE}`).unprepared;
        yield* sql.unsafe(
          `CREATE TABLE ${SIDECAR_TABLE} (
              kind TEXT NOT NULL,
              key TEXT NOT NULL,
              payload_json TEXT NOT NULL,
              PRIMARY KEY (kind, key)
            ) WITHOUT ROWID`,
        ).unprepared;
        for (const capture of SIDECAR_CAPTURES) {
          yield* sql.unsafe(
            `INSERT INTO ${SIDECAR_TABLE} (kind, key, payload_json)
               SELECT ${q(capture.kind)}, captured.* FROM (${capture.select}) AS captured`,
          ).unprepared;
          deferred[capture.kind] = yield* countOf(
            `SELECT COUNT(*) AS n FROM ${SIDECAR_TABLE} WHERE kind = ${q(capture.kind)}`,
          );
        }
        for (const step of neutralizationSteps(cutoff)) {
          neutralized[step.name] = yield* countOf(
            `SELECT COUNT(*) AS n FROM ${step.table} WHERE ${step.where}`,
          );
          yield* sql.unsafe(`UPDATE ${step.table} SET ${step.set} WHERE ${step.where}`).unprepared;
        }
        for (const table of cleared) {
          clearedCounts[table] = yield* countOf(`SELECT COUNT(*) AS n FROM "${table}"`);
          yield* sql.unsafe(`DELETE FROM "${table}"`).unprepared;
        }
      }),
    );
    return {
      neutralized,
      cleared: clearedCounts,
      deferredAutomation: deferred,
    } satisfies NeutralizationReport;
  },
  (effect, file) => withDatabase(file, effect),
);

export interface StartupWorkReport {
  /** Threads per startup recovery kind that a server would act on by itself. */
  readonly recovery: Record<string, ReadonlyArray<string>>;
  readonly limitRecovery: ReadonlyArray<string>;
  readonly enabledScheduledTasks: number;
  readonly outboxRows: number;
  readonly wakeSettings: number;
  readonly openRuns: number;
  readonly ownedWakeDeliveries: number;
  /** Informational: failed latest runs are listed as resumable only when limit recovery arms them. */
  readonly failedLatestRunThreads: number;
  readonly openCoordinationAssignments: number;
}

/**
 * Everything a server started on this database would begin by itself. It is `resumableThreadIds`
 * without failed latest runs: those stay failed history and resume only through `limitRecovery`,
 * which is checked separately here.
 */
export const startupWork = Effect.fn("startupWork")(
  function* (_file: string) {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery: Record<string, ReadonlyArray<string>> = {};
    for (const kind of RECOVERY_KINDS) {
      recovery[kind] = yield* projections.getRecoveryThreadIds(kind);
    }
    const count = (rows: ReadonlyArray<{ n: number }>) => Number(rows[0]?.n ?? 0);
    const limitRecovery = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.limitRecovery') IS NOT NULL ORDER BY thread_id`;
    const enabledScheduledTasks = count(
      yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM scheduled_tasks WHERE enabled <> 0`,
    );
    const outboxRows = count(
      yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM orchestration_v2_effect_outbox`,
    );
    const wakeSettings = count(
      yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM orchestration_v2_coordination_settings WHERE wake_on_result = 1`,
    );
    const openRuns = count(
      yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing','queued','starting','running','waiting')`,
    );
    // What CoordinationWorkService.recover would deliver: completed, undelivered, waking coordinator.
    const ownedWakeDeliveries = count(
      yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM orchestration_v2_coordination_assignments a
        JOIN orchestration_v2_coordination_settings s ON s.coordinator_thread_id = a.coordinator_thread_id
        WHERE s.wake_on_result = 1 AND a.completed_at IS NOT NULL AND a.delivered_at IS NULL`,
    );
    const failedLatestRunThreads = count(
      yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs r
        WHERE r.status = 'failed' AND r.ordinal = (
          SELECT MAX(latest.ordinal) FROM orchestration_v2_projection_runs latest
          WHERE latest.thread_id = r.thread_id)`,
    );
    const openCoordinationAssignments = count(
      yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM orchestration_v2_coordination_assignments
        WHERE status IN ('queued', 'running')`,
    );
    return {
      recovery,
      limitRecovery: limitRecovery.map((row) => row.thread_id),
      enabledScheduledTasks,
      outboxRows,
      wakeSettings,
      openRuns,
      ownedWakeDeliveries,
      failedLatestRunThreads,
      openCoordinationAssignments,
    } satisfies StartupWorkReport;
  },
  (effect, file) =>
    effect.pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: file }))),
      ),
    ),
);

const residualStartupWork = (report: StartupWorkReport): ReadonlyArray<string> => [
  ...Object.entries(report.recovery)
    .filter(([, threads]) => threads.length > 0)
    .map(([kind, threads]) => `recovery ${kind}: ${threads.join(", ")}`),
  ...(report.limitRecovery.length > 0
    ? [`limit recovery armed: ${report.limitRecovery.join(", ")}`]
    : []),
  ...(report.enabledScheduledTasks > 0
    ? [`${report.enabledScheduledTasks} enabled scheduled tasks`]
    : []),
  ...(report.outboxRows > 0 ? [`${report.outboxRows} outbox rows`] : []),
  ...(report.wakeSettings > 0 ? [`${report.wakeSettings} coordination wake settings`] : []),
  ...(report.openRuns > 0 ? [`${report.openRuns} open runs`] : []),
  ...(report.ownedWakeDeliveries > 0
    ? [`${report.ownedWakeDeliveries} coordination results owed to a waking coordinator`]
    : []),
];

const EVENT_TABLES_WITH_SEQUENCE = new Set(["orchestration_v2_events"]);
// Automation and bookkeeping rows are not history; the target's own versions of them were replaced.
// The count tables are kept up to date by triggers on the rows imported into the tables they count.
const NOT_IMPORTED_TABLES = new Set([
  SIDECAR_TABLE,
  "orchestration_v2_projection_turn_item_counts",
  "orchestration_v2_projection_thread_item_counts",
  "orchestration_v2_projection_turn_item_ordinal_buckets",
  "scheduled_tasks",
  "agent_feedback",
  "orchestration_v2_thread_launch_workflows",
]);

/**
 * Copies thread families present only in `targetCopy` into the migrated `file`. Their events get
 * fresh sequence numbers, and the projection high-water mark moves past them because their
 * effects are already in the copied projection rows.
 */
const importTargetOnlyThreads = Effect.fn("importTargetOnlyThreads")(
  function* (_file: string, targetCopy: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      `ATTACH DATABASE ${q(`${NodeURL.pathToFileURL(targetCopy).href}?mode=ro`)} AS tgt`,
    ).unprepared;
    const imported = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TEMP TABLE target_only (thread_id TEXT PRIMARY KEY)`;
        yield* sql`INSERT INTO target_only
            SELECT thread_id FROM tgt.orchestration_v2_projection_threads
            WHERE thread_id NOT IN (SELECT thread_id FROM main.orchestration_v2_projection_threads)`;
        const ids = (yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM target_only ORDER BY thread_id`).map((row) => row.thread_id);
        if (ids.length === 0) return ids;
        yield* sql`INSERT OR IGNORE INTO main.projection_projects
            SELECT * FROM tgt.projection_projects WHERE project_id IN (
              SELECT project_id FROM tgt.orchestration_v2_projection_threads
              WHERE thread_id IN (SELECT thread_id FROM target_only))`;
        const tables = yield* sql<{ name: string }>`
            SELECT m.name FROM main.sqlite_master m, pragma_table_info(m.name, 'main') c
            WHERE m.type = 'table' AND c.name = 'thread_id'
            ORDER BY m.name`;
        for (const { name } of tables) {
          if (NOT_IMPORTED_TABLES.has(name) || name.startsWith("workflow_")) continue;
          const columns = (yield* sql<{ name: string }>`
              SELECT name FROM pragma_table_info(${name}, 'main') ORDER BY cid`)
            .map((column) => `"${column.name}"`)
            .filter((column) => !(EVENT_TABLES_WITH_SEQUENCE.has(name) && column === '"sequence"'));
          const list = columns.join(", ");
          yield* sql.unsafe(
            `INSERT OR IGNORE INTO main."${name}" (${list})
               SELECT ${list} FROM tgt."${name}"
               WHERE thread_id IN (SELECT thread_id FROM target_only)`,
          ).unprepared;
        }
        const eventColumns = (yield* sql<{ name: string }>`
            SELECT name FROM pragma_table_info('orchestration_events', 'main') ORDER BY cid`)
          .map((column) => `"${column.name}"`)
          .filter((column) => column !== '"sequence"')
          .join(", ");
        yield* sql.unsafe(
          `INSERT OR IGNORE INTO main.orchestration_events (${eventColumns})
             SELECT ${eventColumns} FROM tgt.orchestration_events
             WHERE aggregate_kind = 'thread' AND stream_id IN (SELECT thread_id FROM target_only)`,
        ).unprepared;
        yield* sql`INSERT OR IGNORE INTO main.orchestration_v2_projection_context_transfers
            SELECT * FROM tgt.orchestration_v2_projection_context_transfers
            WHERE source_thread_id IN (SELECT thread_id FROM target_only)
               OR target_thread_id IN (SELECT thread_id FROM target_only)`;
        yield* sql`INSERT OR IGNORE INTO main.orchestration_v2_coordination_assignments
            SELECT * FROM tgt.orchestration_v2_coordination_assignments
            WHERE coordinator_thread_id IN (SELECT thread_id FROM target_only)
               OR child_thread_id IN (SELECT thread_id FROM target_only)`;
        yield* sql`INSERT OR IGNORE INTO main.orchestration_v2_projection_provider_sessions
            SELECT * FROM tgt.orchestration_v2_projection_provider_sessions
            WHERE provider_session_id IN (
              SELECT provider_session_id FROM tgt.orchestration_v2_projection_provider_session_bindings
              WHERE thread_id IN (SELECT thread_id FROM target_only))`;
        yield* sql`UPDATE main.orchestration_v2_projection_metadata
            SET last_sequence = MAX(last_sequence,
              COALESCE((SELECT MAX(sequence) FROM main.orchestration_v2_events), 0))`;
        return ids;
      }),
    );
    yield* sql`DROP TABLE IF EXISTS temp.target_only`;
    yield* sql`DETACH DATABASE tgt`;
    if (imported.length > 0) yield* rebuildMessageSearch(sql);
    return imported;
  },
  (effect, file) => withDatabase(file, effect),
);

const SETTINGS_FILE = "settings.json";
const SIDE_FILES = ["client-settings.json", "keybindings.json", "keybindings-migrations"] as const;

const readJsonObject = (file: string): Record<string, unknown> | undefined | "invalid" => {
  if (!exists(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : "invalid";
  } catch {
    return "invalid";
  }
};

/**
 * Source keys win, except `providerInstances`, which only the destination owns (they point at
 * its binaries and secrets). Auto-resume of limited threads is forced off so a copied failed
 * thread cannot resume itself.
 */
const mergeSettings = (
  source: Record<string, unknown>,
  target: Record<string, unknown> | undefined,
) => {
  const { providerInstances: _ignored, ...sourceRest } = source;
  const merged: Record<string, unknown> = { ...target, ...sourceRest };
  if (target !== undefined && "providerInstances" in target) {
    merged.providerInstances = target.providerInstances;
  } else {
    delete merged.providerInstances;
  }
  const forcedOff = merged.autoResumeLimitedThreads === true;
  if (forcedOff) merged.autoResumeLimitedThreads = false;
  return { merged, forcedOff };
};

const attachmentsPlan = (sourceDir: string) => {
  const tree = hashTree(sourceDir);
  const files = Object.values(tree).filter((entry) => entry.startsWith("f:"));
  return {
    files: files.length,
    bytes: files.reduce((total, entry) => total + Number(entry.split(":")[1]), 0),
    sha256: digestOfTree(tree),
  };
};

const copyAttachments = (sourceDir: string, targetDir: string): void => {
  if (!exists(sourceDir)) return;
  const walk = (from: string, to: string): void => {
    NodeFS.mkdirSync(to, { recursive: true });
    for (const name of NodeFS.readdirSync(from)) {
      const source = NodePath.join(from, name);
      const target = NodePath.join(to, name);
      const info = NodeFS.lstatSync(source);
      if (info.isDirectory()) walk(source, target);
      else if (info.isFile()) {
        if (
          exists(target) &&
          NodeFS.statSync(target).size === info.size &&
          sha256File(target) === sha256File(source)
        ) {
          continue;
        }
        NodeFS.copyFileSync(source, target, NodeFS.constants.COPYFILE_FICLONE);
      }
    }
  };
  walk(sourceDir, targetDir);
};

const toRefusal =
  (reason: "source-in-use" | "target-in-use") => (cause: { readonly message?: string }) =>
    new TransferHomeError({ reason, detail: cause.message ?? String(cause), cause });

const fileStamp = (iso: string) => iso.replaceAll(/[:.]/g, "-");

const toJson = (value: unknown): string => JSON.stringify(value);
const toPrettyJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const guardTarget = Effect.fn("guardTarget")(function* (
  targetStateDir: string,
  sharedHome: string,
) {
  const live = NodePath.join(sharedHome, "userdata");
  if (
    comparablePath(targetStateDir) === comparablePath(live) ||
    comparablePath(targetStateDir) === comparablePath(sharedHome) ||
    sameFileIdentity(
      NodePath.join(targetStateDir, DATABASE_FILE),
      NodePath.join(live, DATABASE_FILE),
    )
  ) {
    return yield* new TransferHomeError({
      reason: "live-default-target",
      detail: `'${targetStateDir}' is the live default home's state. Pick the Dev home instead.`,
    });
  }
});

const makeBackup = (targetStateDir: string, backupRoot: string, nowIso: string) =>
  attempt("backup-failed", `backing up ${targetStateDir}`, () => {
    const destination = NodePath.join(backupRoot, fileStamp(nowIso));
    const stateCopy = NodePath.join(destination, "state");
    NodeFS.mkdirSync(destination, { recursive: true });
    NodeFS.cpSync(targetStateDir, stateCopy, {
      recursive: true,
      preserveTimestamps: true,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    const original = hashTree(targetStateDir);
    const copied = hashTree(stateCopy);
    if (JSON.stringify(original) !== JSON.stringify(copied)) {
      throw new Error("the backup does not match the target byte for byte");
    }
    NodeFS.writeFileSync(
      NodePath.join(destination, BACKUP_META_FILE),
      JSON.stringify(
        {
          formatVersion: MANIFEST_VERSION,
          targetStateDir,
          createdAt: nowIso,
          files: Object.keys(copied).length,
          treeSha256: digestOfTree(copied),
        },
        null,
        2,
      ),
    );
    return destination;
  });

export const runTransferHome = Effect.fn("runTransferHome")(function* (
  input: TransferHomeInput,
  options: TransferHomeOptions = {},
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const dryRun = input.dryRun === true;
  const keepTargetOnlyThreads = input.keepTargetOnlyThreads === true;
  const allowOpenRuns = input.allowOpenRuns === true;
  const allowResidualRecovery = input.allowResidualRecovery === true;
  const sharedHome = NodePath.resolve(options.sharedHome ?? NodePath.join(NodeOS.homedir(), ".t3"));

  const sourceHome = NodePath.resolve(input.sourceHome);
  const targetHome = NodePath.resolve(input.targetHome);
  const sourceStateDir = findStateDir(sourceHome);
  if (sourceStateDir === undefined) {
    return yield* new TransferHomeError({
      reason: "source-missing",
      detail: `No ${DATABASE_FILE} under '${sourceHome}' (looked in ., userdata and dev).`,
    });
  }
  const targetStateDir = findStateDir(targetHome) ?? defaultTargetStateDir(targetHome);
  const sourceDatabase = NodePath.join(sourceStateDir, DATABASE_FILE);
  const targetDatabase = NodePath.join(targetStateDir, DATABASE_FILE);

  if (
    comparablePath(sourceStateDir) === comparablePath(targetStateDir) ||
    sameFileIdentity(sourceDatabase, targetDatabase)
  ) {
    return yield* new TransferHomeError({
      reason: "same-home",
      detail: "The source and target homes are the same.",
    });
  }
  if (
    isInside(comparablePath(sourceStateDir), comparablePath(targetStateDir)) ||
    isInside(comparablePath(targetStateDir), comparablePath(sourceStateDir))
  ) {
    return yield* new TransferHomeError({
      reason: "overlapping-homes",
      detail: "One home sits inside the other; the backup and copy would include both.",
    });
  }
  yield* guardTarget(targetStateDir, sharedHome);

  const backupRoot = NodePath.resolve(
    input.backupDir ??
      NodePath.join(
        NodePath.dirname(targetStateDir),
        `${NodePath.basename(targetStateDir)}.transfer-backups`,
      ),
  );
  if (
    comparablePath(backupRoot) === comparablePath(targetStateDir) ||
    isInside(comparablePath(targetStateDir), comparablePath(backupRoot))
  ) {
    return yield* new TransferHomeError({
      reason: "usage",
      detail: "The backup directory must be outside the target home.",
    });
  }

  yield* ensureNotInUse(sourceDatabase).pipe(Effect.mapError(toRefusal("source-in-use")));
  yield* ensureNotInUse(targetDatabase).pipe(Effect.mapError(toRefusal("target-in-use")));

  const work = yield* Effect.acquireRelease(
    attempt("io", "creating a work directory", () =>
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "transfer-home-")),
    ),
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
  );
  const snapshot = NodePath.join(work, "snapshot.sqlite");
  const warnings: Array<string> = [];

  yield* Console.log(`Reading ${sourceDatabase} through a private copy...`);
  yield* vacuumCopy(sourceDatabase, work, snapshot);
  const sourceHead = readMigrationHead(snapshot);
  const running = openRunIds(snapshot);
  if (running.length > 0) {
    if (!allowOpenRuns) {
      return yield* new TransferHomeError({
        reason: "source-has-running-run",
        detail: `The source lists ${running.length} open runs. Stop the source app and let them settle, or pass --allow-open-runs to interrupt them in the copy.`,
        runIds: running.slice(0, 20),
      });
    }
    warnings.push(`${running.length} open source runs were interrupted in the copy.`);
  }

  yield* Console.log("Migrating the copy to this build...");
  yield* migrateFile(snapshot).pipe(
    Effect.mapError(
      (cause) =>
        new TransferHomeError({
          reason: "source-newer-than-build",
          detail: `Migrating the source copy failed (source head ${sourceHead}). A source newer than this build cannot be moved down.`,
          cause,
        }),
    ),
  );
  const migrationHead = readMigrationHead(snapshot);

  let previousTargetHead: number | null = null;
  if (exists(targetDatabase)) {
    const probe = NodePath.join(work, "target-probe.sqlite");
    yield* vacuumCopy(targetDatabase, work, probe);
    previousTargetHead = readMigrationHead(probe);
  }

  let keptTargetOnlyThreads: ReadonlyArray<string> = [];
  if (keepTargetOnlyThreads && exists(targetDatabase)) {
    const targetCopy = NodePath.join(work, "target.sqlite");
    yield* vacuumCopy(targetDatabase, work, targetCopy);
    yield* migrateFile(targetCopy);
    keptTargetOnlyThreads = yield* importTargetOnlyThreads(snapshot, targetCopy);
    if (keptTargetOnlyThreads.length > 0) {
      warnings.push(
        `${keptTargetOnlyThreads.length} target-only threads were re-imported; see TransferHomeInput.keepTargetOnlyThreads for the risks.`,
      );
    }
  }

  yield* Console.log("Neutralizing automation in the copy...");
  const report = yield* neutralizeDatabase(snapshot);
  const startup = yield* startupWork(snapshot);
  const residual = residualStartupWork(startup);
  if (residual.length > 0) {
    if (!allowResidualRecovery) {
      return yield* new TransferHomeError({
        reason: "residual-startup-work",
        detail: `A server started on the transferred database would still act by itself: ${residual.join("; ")}. Pass --allow-residual-recovery to transfer anyway.`,
      });
    }
    warnings.push(`Residual startup work was allowed: ${residual.join("; ")}.`);
  }

  const tables = tableDigests(snapshot);
  const databaseSha256 = sha256Text(toJson(tables));
  const providerInstanceIds = readRows<{ id: string }>(
    snapshot,
    `SELECT DISTINCT provider_instance_id AS id FROM orchestration_v2_projection_runs
       WHERE provider_instance_id IS NOT NULL ORDER BY 1`,
  ).map((row) => row.id);

  const sourceSettings = readJsonObject(NodePath.join(sourceStateDir, SETTINGS_FILE));
  const targetSettings = readJsonObject(NodePath.join(targetStateDir, SETTINGS_FILE));
  let settingsPlan: ReturnType<typeof mergeSettings> | undefined;
  if (sourceSettings === "invalid" || targetSettings === "invalid") {
    warnings.push("settings.json was not a JSON object on one side; it was left alone.");
  } else if (sourceSettings !== undefined) {
    settingsPlan = mergeSettings(sourceSettings, targetSettings);
  }
  const sideFiles = SIDE_FILES.filter((name) => exists(NodePath.join(sourceStateDir, name)));
  const attachments = attachmentsPlan(NodePath.join(sourceStateDir, "attachments"));

  const manifestBase = {
    formatVersion: MANIFEST_VERSION,
    sourceStateDir,
    targetStateDir,
    sourceMigrationHead: sourceHead,
    migrationHead,
    options: { keepTargetOnlyThreads, allowOpenRuns, allowResidualRecovery },
    tables,
    databaseSha256,
    neutralized: report.neutralized,
    cleared: report.cleared,
    deferredAutomation: report.deferredAutomation,
    keptTargetOnlyThreads,
    informational: {
      failedLatestRunThreads: startup.failedLatestRunThreads,
      openCoordinationAssignments: startup.openCoordinationAssignments,
      providerInstanceIds,
    },
    attachments,
    settings: {
      merged: settingsPlan !== undefined,
      keys: settingsPlan === undefined ? [] : Object.keys(settingsPlan.merged).toSorted(),
      autoResumeLimitedThreadsForcedOff: settingsPlan?.forcedOff === true,
    },
    copiedFiles: sideFiles,
    warnings,
  } satisfies Omit<TransferManifest, "run">;

  const finish = (backupPath: string | undefined, manifestPath: string | undefined) => {
    const manifest: TransferManifest = {
      ...manifestBase,
      run: {
        createdAt: nowIso,
        dryRun,
        previousTargetMigrationHead: previousTargetHead,
        backupPath: backupPath ?? null,
      },
    };
    return { manifest, manifestPath, backupPath } satisfies TransferHomeResult;
  };

  if (dryRun) {
    yield* Console.log("Dry run: nothing was written.");
    return finish(undefined, undefined);
  }

  let backupPath: string | undefined;
  if (exists(targetStateDir)) {
    yield* Console.log(`Backing up ${targetStateDir} to ${backupRoot}...`);
    backupPath = yield* makeBackup(targetStateDir, backupRoot, nowIso);
  }

  yield* Console.log("Installing...");
  const manifestPath = NodePath.join(targetStateDir, MANIFEST_FILE);
  const result = finish(backupPath, manifestPath);
  yield* attempt("install-failed", `writing into ${targetStateDir}`, () => {
    NodeFS.mkdirSync(targetStateDir, { recursive: true });
    // Files first: the database that references them goes in last, in one rename.
    copyAttachments(
      NodePath.join(sourceStateDir, "attachments"),
      NodePath.join(targetStateDir, "attachments"),
    );
    for (const name of sideFiles) {
      writeFileAtomic(
        NodePath.join(targetStateDir, name),
        NodeFS.readFileSync(NodePath.join(sourceStateDir, name)),
      );
    }
    if (settingsPlan !== undefined) {
      writeFileAtomic(
        NodePath.join(targetStateDir, SETTINGS_FILE),
        toPrettyJson(settingsPlan.merged),
      );
    }

    const candidate = `${targetDatabase}.transfer-tmp`;
    for (const suffix of ["", "-wal", "-shm"])
      NodeFS.rmSync(`${candidate}${suffix}`, { force: true });
    const handle = new NodeSqlite.DatabaseSync(snapshot);
    try {
      handle.exec(`VACUUM INTO ${sqlLiteral(candidate)}`);
    } finally {
      handle.close();
    }
    const copied = tableDigests(candidate);
    if (toJson(copied) !== toJson(tables)) {
      throw new Error("the compacted database does not match the prepared one");
    }
    const check = new NodeSqlite.DatabaseSync(candidate);
    try {
      const verdict = check.prepare("PRAGMA quick_check").get();
      if (verdict?.quick_check !== "ok")
        throw new Error("the compacted database failed quick_check");
      // VACUUM INTO drops WAL mode; servers expect it.
      check.exec("PRAGMA journal_mode = WAL");
    } finally {
      check.close();
    }
    for (const suffix of ["-wal", "-shm"]) NodeFS.rmSync(`${candidate}${suffix}`, { force: true });
    for (const suffix of ["-wal", "-shm"])
      NodeFS.rmSync(`${targetDatabase}${suffix}`, { force: true });
    NodeFS.chmodSync(candidate, 0o600);
    NodeFS.renameSync(candidate, targetDatabase);
    writeFileAtomic(manifestPath, toPrettyJson(result.manifest));
  }).pipe(
    Effect.tapError(() =>
      Console.log(
        backupPath === undefined
          ? "Install failed; the target had no previous state."
          : `Install failed. Restore with: --rollback ${backupPath}`,
      ),
    ),
  );
  return result;
}, Effect.scoped);

/** Restores a backup made by `runTransferHome`. The state it replaces is kept beside it. */
export const rollbackTransferHome = Effect.fn("rollbackTransferHome")(function* (
  backupPath: string,
  options: TransferHomeOptions = {},
) {
  const sharedHome = NodePath.resolve(options.sharedHome ?? NodePath.join(NodeOS.homedir(), ".t3"));
  const backup = NodePath.resolve(backupPath);
  const meta = yield* attempt(
    "rollback-failed",
    `reading ${BACKUP_META_FILE}`,
    () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(backup, BACKUP_META_FILE), "utf8")) as {
        readonly targetStateDir: string;
        readonly treeSha256: string;
      },
  );
  const stateCopy = NodePath.join(backup, "state");
  const targetStateDir = meta.targetStateDir;
  yield* guardTarget(targetStateDir, sharedHome);

  const targetDatabase = NodePath.join(targetStateDir, DATABASE_FILE);
  yield* ensureNotInUse(targetDatabase).pipe(Effect.mapError(toRefusal("target-in-use")));

  const stamp = fileStamp(DateTime.formatIso(yield* DateTime.now));
  const staged = `${targetStateDir}.rollback-${stamp}`;
  const aside = `${targetStateDir}.pre-rollback-${stamp}`;
  yield* attempt("rollback-failed", `restoring ${targetStateDir}`, () => {
    if (digestOfTree(hashTree(stateCopy)) !== meta.treeSha256) {
      throw new Error("the backup changed since it was made");
    }
    NodeFS.cpSync(stateCopy, staged, {
      recursive: true,
      preserveTimestamps: true,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    if (digestOfTree(hashTree(staged)) !== meta.treeSha256) {
      NodeFS.rmSync(staged, { recursive: true, force: true });
      throw new Error("the staged restore does not match the backup");
    }
    if (exists(targetStateDir)) NodeFS.renameSync(targetStateDir, aside);
    NodeFS.renameSync(staged, targetStateDir);
  });
  return { targetStateDir, replacedStateKeptAt: exists(aside) ? aside : undefined };
});

const transferHomeCommand = Command.make(
  "transfer-home",
  {
    sourceHome: Flag.String("source-home").pipe(
      Flag.optional,
      Flag.withDescription("State of the home to copy from, for example Beta. Only read."),
    ),
    targetHome: Flag.String("target-home").pipe(
      Flag.optional,
      Flag.withDescription(
        "State of the home to copy into, for example Dev. Backed up, then replaced.",
      ),
    ),
    backupDir: Flag.String("backup-dir").pipe(
      Flag.optional,
      Flag.withDescription("Where backups go. Defaults to a folder next to the target."),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Prepare and verify everything, write nothing."),
    ),
    keepTargetOnlyThreads: Flag.Boolean("keep-target-only-threads").pipe(
      Flag.withDescription("Re-import thread families that exist only in the target's database."),
    ),
    allowOpenRuns: Flag.Boolean("allow-open-runs").pipe(
      Flag.withDescription("Transfer even if the source lists open runs; they are interrupted."),
    ),
    allowResidualRecovery: Flag.Boolean("allow-residual-recovery").pipe(
      Flag.withDescription("Transfer even if startup recovery would still find work."),
    ),
    rollback: Flag.String("rollback").pipe(
      Flag.optional,
      Flag.withDescription("Restore the target from a backup folder made by an earlier run."),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.rollback)) {
        const restored = yield* rollbackTransferHome(flags.rollback.value);
        yield* Console.log(`Restored ${restored.targetStateDir} from ${flags.rollback.value}.`);
        if (restored.replacedStateKeptAt !== undefined) {
          yield* Console.log(`The state it replaced is kept at ${restored.replacedStateKeptAt}.`);
        }
        return;
      }
      if (Option.isNone(flags.sourceHome) || Option.isNone(flags.targetHome)) {
        return yield* new TransferHomeError({
          reason: "usage",
          detail: "Pass --source-home and --target-home (or --rollback <backup>).",
        });
      }
      const result = yield* runTransferHome({
        sourceHome: flags.sourceHome.value,
        targetHome: flags.targetHome.value,
        backupDir: Option.getOrUndefined(flags.backupDir),
        dryRun: flags.dryRun,
        keepTargetOnlyThreads: flags.keepTargetOnlyThreads,
        allowOpenRuns: flags.allowOpenRuns,
        allowResidualRecovery: flags.allowResidualRecovery,
      });
      const { manifest } = result;
      yield* Console.log("");
      yield* Console.log(
        `${manifest.run.dryRun ? "Dry run for" : "Transferred into"} ${manifest.targetStateDir}`,
      );
      yield* Console.log(
        `  migration head: ${manifest.sourceMigrationHead} -> ${manifest.migrationHead}`,
      );
      for (const table of [
        "orchestration_v2_projection_threads",
        "orchestration_v2_projection_messages",
        "orchestration_v2_projection_turn_items",
        "projection_projects",
      ]) {
        yield* Console.log(`  ${table}: ${manifest.tables[table]?.rows ?? 0}`);
      }
      yield* Console.log(
        `  attachments: ${manifest.attachments.files} files, ${manifest.attachments.bytes} bytes`,
      );
      yield* Console.log(
        `  deferred automation: ${toJson(manifest.deferredAutomation)} (table ${SIDECAR_TABLE})`,
      );
      for (const warning of manifest.warnings) yield* Console.log(`  warning: ${warning}`);
      if (result.backupPath !== undefined) yield* Console.log(`  backup: ${result.backupPath}`);
      if (result.manifestPath !== undefined)
        yield* Console.log(`  manifest: ${result.manifestPath}`);
      if (!manifest.run.dryRun) {
        yield* Console.log(
          "  Stop Beta before using Dev: both resume the same native sessions, so only one may write.",
        );
      }
    }),
).pipe(
  Command.withDescription(
    "Copy a full T3 home (threads, attachments, settings) into another home with automation neutralized.",
  ),
);

if (import.meta.main) {
  Command.run(transferHomeCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, PlatformNodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}
