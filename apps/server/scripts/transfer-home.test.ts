// Fixtures are real directories, and the continuation proof reads a Claude transcript from disk.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ClaudeAdapter from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { makeFakeClaudeQueryRunner } from "../src/orchestration-v2/Adapters/ClaudeQueryFake.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import {
  hashTree,
  rollbackTransferHome,
  runTransferHome,
  startupWork,
  tableDigests,
  type TransferManifest,
} from "./transfer-home.ts";

const DATABASE = "statev2.sqlite";
const decodeProviderThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ProviderThread)),
);
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

const query = <Row extends object>(databasePath: string, text: string) =>
  withDatabase(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql.unsafe<Row>(text);
    }),
  );

const claudeNativeId = "native-claude-session-1";
const claudeCwd = "/work/alpha/wt";
const claudeProviderThreadJson = {
  id: "provider-thread-claude",
  driver: "claudeAgent",
  providerInstanceId: "claudeAgent",
  providerSessionId: "session-claude",
  appThreadId: "thread-claude",
  ownerNodeId: null,
  nativeThreadRef: { driver: "claudeAgent", nativeId: claudeNativeId, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "active",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [{ taskId: "task-1", kind: "command", description: "dev server" }],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const pullRequestWithWatch = {
  host: "github.com",
  repository: "owner/repo",
  number: 7,
  url: "https://github.com/owner/repo/pull/7",
  source: "agent",
  linkedAt: "2026-08-01T00:00:00.000Z",
  snapshot: null,
  stack: null,
  watch: {
    startedAt: "2026-08-01T00:00:00.000Z",
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: "2026-08-01T00:00:00.000Z",
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  },
};

interface FixtureThread {
  readonly id: string;
  readonly project: string;
  readonly updatedAt: string;
  readonly payload: object;
  readonly archivedAt?: string | null;
  readonly run?: { readonly status: string; readonly payload?: object };
}

const insertThread = Effect.fn("transferHomeTest.insertThread")(function* (
  sql: SqlClient.SqlClient,
  thread: FixtureThread,
) {
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, payload_json)
    VALUES (${thread.id}, ${thread.project}, ${`Title ${thread.id}`}, 'claudeAgent', 'full-access',
      'default', NULL, '2026-08-01T00:00:00.000Z', ${thread.updatedAt}, ${thread.archivedAt ?? null},
      ${JSON.stringify(thread.payload)})`;
  yield* sql`INSERT INTO orchestration_events
    (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
      payload_json, metadata_json, application_event_version)
    VALUES (${`event-${thread.id}`}, 'thread', ${thread.id}, 0, 'thread.created',
      '2026-08-01T00:00:00.000Z', 'user', '{}', '{}', 2)`;
  if (thread.run !== undefined) {
    const runPayload = JSON.stringify({
      status: thread.run.status,
      startedAt: "2026-08-02T00:00:00.000Z",
      completedAt: null,
      ...thread.run.payload,
    });
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${`run-${thread.id}`}, ${thread.id}, 1, 'claudeAgent', ${thread.run.status},
        '2026-08-02T00:00:00.000Z', ${runPayload})`;
  }
});

const insertHistory = Effect.fn("transferHomeTest.insertHistory")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  for (const [ordinal, role, text] of [
    [1, "user", "Please read the file"],
    [2, "assistant", "I read it; it says hello"],
    [3, "user", "Thanks, continue tomorrow"],
  ] as const) {
    const payload = JSON.stringify({ role, text, attachments: [] });
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json, search_text)
      VALUES (${`message-${threadId}-${ordinal}`}, ${threadId}, ${`run-${threadId}`}, ${role}, 0,
        '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', ${payload}, ${text})`;
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${`item-${threadId}-${ordinal}`}, ${threadId}, ${`run-${threadId}`}, ${ordinal},
        ${role === "user" ? "user_message" : "assistant_message"}, 'completed',
        '2026-08-02T00:00:00.000Z', ${payload})`;
  }
});

const createBetaHome = Effect.fn("transferHomeTest.createBetaHome")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(home, { recursive: true });
  const databasePath = NodePath.join(home, DATABASE);
  yield* withDatabase(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const scripts = JSON.stringify([
        { id: "lint", name: "Lint", command: "vp lint", icon: "lint", runOnWorktreeCreate: false },
        {
          id: "teardown",
          name: "Teardown",
          command: "./teardown",
          icon: "configure",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at, pinned_at)
        VALUES
        ('project-a', 'Alpha', '/work/alpha', ${scripts}, '2026-08-01', '2026-08-03', NULL, NULL),
        ('project-b', 'Beta', '/work/beta', '[]', '2026-08-01', '2026-08-02', NULL, '2026-08-02')`;

      const threads: ReadonlyArray<FixtureThread> = [
        {
          id: "thread-claude",
          project: "project-a",
          updatedAt: "2026-08-03T00:00:00.000Z",
          run: { status: "completed", payload: { completedAt: "2026-08-02T00:05:00.000Z" } },
          payload: {
            worktreePath: claudeCwd,
            pinnedAt: "2026-08-03T00:00:00.000Z",
            pinOrderKey: "a0",
            activeOrderKey: "b1",
            group: { id: "group-1", name: "Group one" },
            coordination: {
              coordinatorThreadId: "thread-coord",
              setAt: "2026-08-01T00:00:00.000Z",
              setBy: { actor: "agent", threadId: "thread-coord" },
            },
            pullRequests: [pullRequestWithWatch],
          },
        },
        {
          id: "thread-coord",
          project: "project-a",
          updatedAt: "2026-08-03T00:00:00.000Z",
          run: { status: "completed" },
          payload: {},
        },
        {
          id: "thread-archived",
          project: "project-a",
          updatedAt: "2026-08-02T00:00:00.000Z",
          archivedAt: "2026-08-02T00:00:00.000Z",
          run: { status: "completed" },
          payload: { archivedAt: "2026-08-02T00:00:00.000Z" },
        },
        {
          id: "thread-running",
          project: "project-b",
          updatedAt: "2026-08-04T00:00:00.000Z",
          run: { status: "running" },
          payload: { limitRecovery: { autoResume: true }, titleRegeneration: { requestId: "r" } },
        },
        {
          id: "thread-steer",
          project: "project-b",
          updatedAt: "2026-08-04T00:00:00.000Z",
          run: { status: "completed" },
          payload: {},
        },
        {
          id: "thread-queued",
          project: "project-b",
          updatedAt: "2026-08-04T00:00:00.000Z",
          run: { status: "queued" },
          payload: {},
        },
        {
          id: "thread-delegated",
          project: "project-b",
          updatedAt: "2026-08-04T00:00:00.000Z",
          run: {
            status: "completed",
            payload: {
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: { generation: 1, messageId: "m", taskIds: ["task"] },
              },
            },
          },
          payload: {},
        },
      ];
      for (const thread of threads) yield* insertThread(sql, thread);
      yield* insertHistory(sql, "thread-claude");
      yield* insertHistory(sql, "thread-archived");

      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, root_node_id, kind, status, started_at, payload_json)
        VALUES ('node-running', 'thread-running', 'run-thread-running', 'node-running',
          'root_turn', 'running', '2026-08-02T00:00:00.000Z', '{"status":"running"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
        ('item-cmd', 'thread-running', 'run-thread-running', 1, 'command_execution', 'running',
          '2026-08-04', '{"status":"running"}'),
        ('item-steer', 'thread-steer', 'run-thread-steer', 1, 'user_message', 'pending',
          '2026-08-04', '{"status":"pending","inputIntent":"steer"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('request-1', 'thread-running', 'node-running', 'approval', 'pending',
          '2026-08-04', '{"status":"pending"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
        VALUES ('subagent-1', 'thread-running', 'node-running', 'claudeAgent', 'provider_native',
          'running', '2026-08-04', '{"status":"running"}')`;

      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
        (provider_session_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('session-claude', 'thread-claude', 'claudeAgent', 'running', '2026-08-03',
          '{"status":"running","lastError":null}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
        (provider_session_id, thread_id) VALUES ('session-claude', 'thread-claude')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, provider_session_id, status, first_run_ordinal,
          last_run_ordinal, updated_at, payload_json)
        VALUES ('provider-thread-claude', 'thread-claude', 'claudeAgent', 'session-claude', 'active',
          1, 1, '2026-08-03', ${JSON.stringify(claudeProviderThreadJson)})`;

      yield* sql`UPDATE orchestration_v2_projection_threads
        SET active_provider_thread_id = 'provider-thread-claude' WHERE thread_id = 'thread-claude'`;
      yield* sql`INSERT INTO orchestration_v2_thread_coordination
        (thread_id, coordinator_thread_id, set_at, set_by_actor, set_by_thread_id)
        VALUES ('thread-claude', 'thread-coord', '2026-08-01T00:00:00.000Z', 'agent', 'thread-coord')`;
      yield* sql`INSERT INTO orchestration_v2_coordination_assignments
        (assignment_id, coordinator_thread_id, child_thread_id, instructions, status,
          created_by_actor, child_message_id, created_at, updated_at, completed_at)
        VALUES
        ('assign-open', 'thread-coord', 'thread-claude', 'Do it', 'running', 'user',
          'message:coordination-assign:assign-open', '2026-08-01', '2026-08-01', NULL),
        ('assign-owed', 'thread-coord', 'thread-claude', 'Done', 'completed', 'user',
          'message:coordination-assign:assign-owed', '2026-08-01', '2026-08-02', '2026-08-02')`;
      yield* sql`INSERT INTO orchestration_v2_coordination_settings
        (coordinator_thread_id, wake_on_result, updated_at) VALUES ('thread-coord', 1, '2026-08-01')`;

      yield* sql`INSERT INTO scheduled_tasks
        (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
          model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, last_run_status, run_count)
        VALUES ('task-1', 'Nightly', 'Run it', 1, '{}', 'project-a', '{}', '{}',
          'full-access', 'default', 'user', 'user', '2026-08-01', '2026-08-01', 'never', 0)`;
      yield* sql`INSERT INTO scheduled_task_webhook_pending
        (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json)
        VALUES ('delivery-1', 'task-1', 'key-1', 1900000000000, '{}', '{}', '[]')`;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at,
          created_at, updated_at)
        VALUES ('effect-1', 'command-1', 'thread-claude', 'dispatch', '{}', 'pending',
          '2026-08-01', '2026-08-01', '2026-08-01')`;
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status)
        VALUES ('command-1', 'thread', 'thread-claude', '2026-08-01', 1, 'accepted')`;
      yield* sql`INSERT INTO provider_session_runtime
        (thread_id, provider_name, adapter_key, status, last_seen_at)
        VALUES ('thread-claude', 'claudeAgent', 'claudeAgent', 'running', '2026-08-03')`;
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('session-1', 'user', '[]', 'pairing', '2026-08-01', '2027-08-01')`;
      yield* sql`INSERT INTO auth_pairing_links
        (id, credential, method, scopes, subject, created_at, expires_at)
        VALUES ('link-1', 'secret-credential', 'pairing', '[]', 'user', '2026-08-01', '2027-08-01')`;
      yield* sql`INSERT INTO peer_environment_links
        (environment_id, secret_name, label, urls_json, access, linked_at, expires_at)
        VALUES ('environment-box', 'peer-link-box', 'Box', '["https://box.example"]', 'auto',
          '2026-08-01', '2027-08-01')`;
      yield* sql`INSERT INTO pending_settle_scripts (thread_id, settled_at)
        VALUES ('thread-claude', '2026-08-03')`;
      yield* sql`INSERT INTO workflow_triggers (trigger_id, next_at) VALUES ('trigger-1', '2027-01-01')`;
    }),
  );

  yield* fs.makeDirectory(NodePath.join(home, "attachments", "ab"), { recursive: true });
  yield* fs.writeFile(
    NodePath.join(home, "attachments", "ab", "att1.png"),
    Uint8Array.of(0, 1, 2, 255),
  );
  yield* fs.writeFile(
    NodePath.join(home, "attachments", "att2.bin"),
    Uint8Array.of(9, 8, 7, 0, 0, 1),
  );
  yield* fs.makeDirectory(NodePath.join(home, "secrets"), { recursive: true });
  yield* fs.writeFileString(NodePath.join(home, "secrets", "beta-secret"), "beta-only");
  yield* fs.writeFileString(NodePath.join(home, "environment-id"), "env-beta\n");
  yield* fs.writeFileString(NodePath.join(home, "anonymous-id"), "anon-beta\n");
  yield* fs.writeFileString(
    NodePath.join(home, "settings.json"),
    JSON.stringify({
      theme: "beta",
      shared: 1,
      autoResumeLimitedThreads: true,
      providerInstances: { "beta-only": {} },
    }),
  );
  yield* fs.writeFileString(NodePath.join(home, "client-settings.json"), '{"sidebar":"beta"}');
  yield* fs.writeFileString(NodePath.join(home, "keybindings.json"), '[{"key":"a"}]');
  yield* fs.writeFileString(NodePath.join(home, "keybindings-migrations"), "m1\n");
  return home;
});

const createDevHome = Effect.fn("transferHomeTest.createDevHome")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(home, { recursive: true });
  yield* withDatabase(
    NodePath.join(home, DATABASE),
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
        VALUES ('project-dev', 'Dev only', '/work/dev', '[]', '2026-07-01', '2026-07-02', NULL)`;
      yield* insertThread(sql, {
        id: "thread-dev-only",
        project: "project-dev",
        updatedAt: "2026-07-02T00:00:00.000Z",
        run: { status: "running" },
        payload: { limitRecovery: { autoResume: true } },
      });
      yield* insertHistory(sql, "thread-dev-only");
    }),
  );
  yield* fs.makeDirectory(NodePath.join(home, "secrets"), { recursive: true });
  yield* fs.writeFileString(NodePath.join(home, "secrets", "dev-secret"), "dev-only");
  yield* fs.writeFileString(NodePath.join(home, "environment-id"), "env-dev\n");
  yield* fs.makeDirectory(NodePath.join(home, "attachments"), { recursive: true });
  yield* fs.writeFileString(NodePath.join(home, "attachments", "dev-att"), "dev attachment");
  yield* fs.writeFileString(
    NodePath.join(home, "settings.json"),
    JSON.stringify({ theme: "dev", devOnly: true, providerInstances: { "dev-claude": {} } }),
  );
  return home;
});

const makeWorld = Effect.fn("transferHomeTest.makeWorld")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "transfer-home-test-" });
  const beta = yield* createBetaHome(NodePath.join(root, "beta"));
  const dev = yield* createDevHome(NodePath.join(root, "dev"));
  const sharedHome = NodePath.join(root, "shared-live");
  yield* fs.makeDirectory(NodePath.join(sharedHome, "userdata"), { recursive: true });
  return { root, beta, dev, sharedHome, backups: NodePath.join(root, "backups") };
});

const transfer = (
  world: Effect.Success<ReturnType<typeof makeWorld>>,
  extra: Partial<Parameters<typeof runTransferHome>[0]> = {},
) =>
  runTransferHome(
    {
      sourceHome: world.beta,
      targetHome: world.dev,
      backupDir: world.backups,
      allowOpenRuns: true,
      ...extra,
    },
    { sharedHome: world.sharedHome },
  );

const stableManifest = (manifest: TransferManifest) => {
  const { run: _run, ...stable } = manifest;
  return stable;
};

const readManifest = (dev: string): TransferManifest =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(dev, "transfer-manifest.json"), "utf8"));

const column = <Row extends object, Key extends keyof Row>(rows: ReadonlyArray<Row>, key: Key) =>
  rows.map((row) => row[key]);

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("transfer-home", (it) => {
  it.effect("keeps history, identity and project structure of the source", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* transfer(world);
      const source = NodePath.join(world.beta, DATABASE);
      const target = NodePath.join(world.dev, DATABASE);

      for (const table of [
        "orchestration_v2_projection_messages",
        "orchestration_v2_projection_threads",
        "orchestration_events",
        "projection_projects",
        "orchestration_v2_thread_coordination",
        "orchestration_v2_coordination_assignments",
      ]) {
        const before = tableDigests(source)[table];
        const after = tableDigests(target)[table];
        // Threads and projects change only where neutralization touches them (checked below).
        if (table === "orchestration_v2_projection_threads" || table === "projection_projects") {
          assert.equal(after?.rows, before?.rows, table);
        } else if (table === "orchestration_v2_coordination_assignments") {
          assert.equal(after?.rows, before?.rows, table);
        } else {
          assert.deepStrictEqual(after, before, table);
        }
      }

      const messages = (db: string) =>
        query<{ message_id: string; payload_json: string; search_text: string }>(
          db,
          "SELECT message_id, payload_json, search_text FROM orchestration_v2_projection_messages ORDER BY message_id",
        );
      assert.deepStrictEqual(yield* messages(target), yield* messages(source));
      const items = (db: string) =>
        query<{ turn_item_id: string; thread_id: string; payload_json: string }>(
          db,
          `SELECT turn_item_id, thread_id, payload_json FROM orchestration_v2_projection_turn_items
           WHERE thread_id IN ('thread-claude', 'thread-archived') ORDER BY turn_item_id`,
        );
      const targetItems = yield* items(target);
      assert.equal(targetItems.length, 6);
      assert.deepStrictEqual(targetItems, yield* items(source));

      const threadIds = (db: string) =>
        query<{ thread_id: string; project_id: string }>(
          db,
          "SELECT thread_id, project_id FROM orchestration_v2_projection_threads ORDER BY thread_id",
        );
      assert.deepStrictEqual(yield* threadIds(target), yield* threadIds(source));

      // Display placement (sidebar order, collapsed groups) is client-side and is not in this file.
      const placement = yield* query<{ payload_json: string; archived_at: string | null }>(
        target,
        `SELECT payload_json, archived_at FROM orchestration_v2_projection_threads
         WHERE thread_id = 'thread-claude'`,
      );
      const payload = JSON.parse(placement[0]?.payload_json ?? "{}");
      assert.equal(payload.pinOrderKey, "a0");
      assert.equal(payload.activeOrderKey, "b1");
      assert.deepStrictEqual(payload.group, { id: "group-1", name: "Group one" });
      assert.equal(payload.worktreePath, claudeCwd);
      assert.deepStrictEqual(payload.coordination, {
        coordinatorThreadId: "thread-coord",
        setAt: "2026-08-01T00:00:00.000Z",
        setBy: { actor: "agent", threadId: "thread-coord" },
      });
      const archived = yield* query<{ archived_at: string | null }>(
        target,
        "SELECT archived_at FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-archived'",
      );
      assert.equal(archived[0]?.archived_at, "2026-08-02T00:00:00.000Z");

      const projects = yield* query<{
        project_id: string;
        workspace_root: string;
        pinned_at: string | null;
      }>(
        target,
        "SELECT project_id, workspace_root, pinned_at FROM projection_projects ORDER BY project_id",
      );
      assert.deepStrictEqual(projects, [
        { project_id: "project-a", workspace_root: "/work/alpha", pinned_at: null },
        { project_id: "project-b", workspace_root: "/work/beta", pinned_at: "2026-08-02" },
      ]);

      const links = (db: string) =>
        query(
          db,
          `SELECT thread_id, coordinator_thread_id, set_at, set_by_actor, set_by_thread_id
           FROM orchestration_v2_thread_coordination ORDER BY thread_id`,
        );
      assert.deepStrictEqual(yield* links(target), yield* links(source));
      const assignments = yield* query<{ assignment_id: string; status: string }>(
        target,
        "SELECT assignment_id, status FROM orchestration_v2_coordination_assignments ORDER BY assignment_id",
      );
      assert.deepStrictEqual(assignments, [
        { assignment_id: "assign-open", status: "running" },
        { assignment_id: "assign-owed", status: "completed" },
      ]);

      // Identity belongs to the target; nothing of the source's identity or secrets arrives.
      const fs = yield* FileSystem.FileSystem;
      assert.equal(
        yield* fs.readFileString(NodePath.join(world.dev, "environment-id")),
        "env-dev\n",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(world.dev, "anonymous-id")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(world.dev, "secrets", "beta-secret")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(world.dev, "secrets", "dev-secret")));

      // Attachments arrive byte for byte; the target's own survive.
      const sourceAttachments = hashTree(NodePath.join(world.beta, "attachments"));
      const targetAttachments = hashTree(NodePath.join(world.dev, "attachments"));
      for (const [entry, digest] of Object.entries(sourceAttachments)) {
        assert.equal(targetAttachments[entry], digest, entry);
      }
      assert.isDefined(targetAttachments["dev-att"]);

      assert.equal(
        yield* fs.readFileString(NodePath.join(world.dev, "client-settings.json")),
        '{"sidebar":"beta"}',
      );
      assert.equal(
        yield* fs.readFileString(NodePath.join(world.dev, "keybindings.json")),
        '[{"key":"a"}]',
      );
      assert.equal(
        yield* fs.readFileString(NodePath.join(world.dev, "keybindings-migrations")),
        "m1\n",
      );
      assert.deepStrictEqual(
        JSON.parse(NodeFS.readFileSync(NodePath.join(world.dev, "settings.json"), "utf8")),
        {
          theme: "beta",
          shared: 1,
          devOnly: true,
          autoResumeLimitedThreads: false,
          providerInstances: { "dev-claude": {} },
        },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("neutralizes work and moves automation into the sidecar table", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* transfer(world);
      const target = NodePath.join(world.dev, DATABASE);

      const one = <Row extends object>(text: string) =>
        query<Row>(target, text).pipe(Effect.map((rows) => rows[0]));
      assert.deepStrictEqual(
        yield* query<{ run_id: string; status: string; completed_at: string | null }>(
          target,
          "SELECT run_id, status, completed_at FROM orchestration_v2_projection_runs WHERE status NOT IN ('completed') ORDER BY run_id",
        ),
        [
          {
            run_id: "run-thread-queued",
            status: "interrupted",
            completed_at: "2026-08-04T00:00:00.000Z",
          },
          {
            run_id: "run-thread-running",
            status: "interrupted",
            completed_at: "2026-08-04T00:00:00.000Z",
          },
        ],
      );
      const runPayload = yield* one<{ status: string }>(
        "SELECT json_extract(payload_json, '$.status') AS status FROM orchestration_v2_projection_runs WHERE run_id = 'run-thread-running'",
      );
      assert.equal(runPayload?.status, "interrupted");
      assert.equal(
        (yield* one<{ delivery: string | null }>(
          "SELECT json_type(payload_json, '$.delegatedCompletion.delivery') AS delivery FROM orchestration_v2_projection_runs WHERE run_id = 'run-thread-delegated'",
        ))?.delivery,
        "null",
      );
      assert.equal(
        (yield* one<{ status: string }>(
          "SELECT status FROM orchestration_v2_projection_nodes WHERE node_id = 'node-running'",
        ))?.status,
        "interrupted",
      );
      assert.deepStrictEqual(
        yield* query<{ turn_item_id: string; status: string }>(
          target,
          "SELECT turn_item_id, status FROM orchestration_v2_projection_turn_items WHERE turn_item_id IN ('item-cmd', 'item-steer') ORDER BY 1",
        ),
        [
          { turn_item_id: "item-cmd", status: "interrupted" },
          { turn_item_id: "item-steer", status: "interrupted" },
        ],
      );
      assert.equal(
        (yield* one<{ status: string }>(
          "SELECT status FROM orchestration_v2_projection_runtime_requests",
        ))?.status,
        "cancelled",
      );
      assert.equal(
        (yield* one<{ status: string }>("SELECT status FROM orchestration_v2_projection_subagents"))
          ?.status,
        "interrupted",
      );
      assert.equal(
        (yield* one<{ status: string; payload: string }>(
          "SELECT status, json_extract(payload_json, '$.status') AS payload FROM orchestration_v2_projection_provider_sessions",
        ))?.status,
        "stopped",
      );
      const providerThread = yield* one<{ status: string; payload_json: string }>(
        "SELECT status, payload_json FROM orchestration_v2_projection_provider_threads",
      );
      assert.equal(providerThread?.status, "idle");
      const decoded = JSON.parse(providerThread?.payload_json ?? "{}");
      assert.equal(decoded.status, "idle");
      assert.deepStrictEqual(decoded.pendingBackgroundTasks, []);
      assert.deepStrictEqual(decoded.nativeThreadRef, claudeProviderThreadJson.nativeThreadRef);

      const threads = yield* query<{
        limit_recovery: string | null;
        regen: string | null;
        watches: number;
      }>(
        target,
        `SELECT json_extract(payload_json, '$.limitRecovery') AS limit_recovery,
           json_extract(payload_json, '$.titleRegeneration') AS regen,
           (SELECT COUNT(*) FROM json_each(payload_json, '$.pullRequests') l
             WHERE json_extract(l.value, '$.watch') IS NOT NULL) AS watches
         FROM orchestration_v2_projection_threads`,
      );
      for (const row of threads) {
        assert.isNull(row.limit_recovery);
        assert.isNull(row.regen);
        assert.equal(row.watches, 0);
      }
      assert.equal(
        (yield* one<{ url: string | null }>(
          "SELECT json_extract(payload_json, '$.pullRequests[0].url') AS url FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-claude'",
        ))?.url,
        "https://github.com/owner/repo/pull/7",
      );
      const scripts = yield* one<{ scripts_json: string }>(
        "SELECT scripts_json FROM projection_projects WHERE project_id = 'project-a'",
      );
      assert.notInclude(scripts?.scripts_json ?? "", "runOnSettle");

      assert.deepStrictEqual(
        yield* one<Record<string, number>>(`SELECT
          (SELECT COUNT(*) FROM scheduled_tasks) AS tasks,
          (SELECT COUNT(*) FROM scheduled_tasks WHERE enabled <> 0) AS enabled,
          (SELECT COUNT(*) FROM scheduled_task_webhook_pending) AS webhooks,
          (SELECT COUNT(*) FROM orchestration_v2_effect_outbox) AS outbox,
          (SELECT COUNT(*) FROM orchestration_command_receipts) AS receipts,
          (SELECT COUNT(*) FROM provider_session_runtime) AS runtime,
          (SELECT COUNT(*) FROM auth_sessions) + (SELECT COUNT(*) FROM auth_pairing_links) AS auth,
          (SELECT COUNT(*) FROM peer_environment_links) AS peers,
          (SELECT COUNT(*) FROM orchestration_v2_coordination_settings) AS wake,
          (SELECT COUNT(*) FROM pending_settle_scripts) AS settle,
          (SELECT COUNT(*) FROM workflow_triggers) AS triggers`),
        {
          tasks: 1,
          enabled: 0,
          webhooks: 0,
          outbox: 0,
          receipts: 0,
          runtime: 0,
          auth: 0,
          peers: 0,
          wake: 0,
          settle: 0,
          triggers: 0,
        },
      );

      const sidecar = yield* query<{ kind: string; key: string; payload_json: string }>(
        target,
        "SELECT kind, key, payload_json FROM transfer_deferred_automation ORDER BY kind, key",
      );
      assert.deepStrictEqual(
        sidecar.map((row) => `${row.kind}:${row.key}`),
        [
          "coordination-settings:thread-coord",
          "pending-settle-script:thread-claude",
          "project-run-on-settle:project-a#teardown",
          "pull-request-watch:thread-claude#0",
          "scheduled-task-enabled:task-1",
          "thread-limit-recovery:thread-running",
          "workflow-trigger:trigger-1",
        ],
      );
      const byKind = Object.fromEntries(
        sidecar.map((row) => [row.kind, JSON.parse(row.payload_json)]),
      );
      assert.deepStrictEqual(byKind["coordination-settings"], {
        coordinatorThreadId: "thread-coord",
        wakeOnResult: 1,
        updatedAt: "2026-08-01",
      });
      assert.deepStrictEqual(byKind["pull-request-watch"].watch, pullRequestWithWatch.watch);
      assert.equal(byKind["project-run-on-settle"].runOnSettle, true);
      assert.deepStrictEqual(byKind["thread-limit-recovery"].limitRecovery, { autoResume: true });

      const manifest = readManifest(world.dev);
      assert.equal(manifest.deferredAutomation["coordination-settings"], 1);
      assert.equal(manifest.cleared["orchestration_v2_effect_outbox"], 1);
      assert.equal(manifest.settings.autoResumeLimitedThreadsForcedOff, true);
      assert.equal(manifest.informational.openCoordinationAssignments, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a server nothing to start by itself", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const result = yield* transfer(world);
      const target = NodePath.join(world.dev, DATABASE);

      const work = yield* startupWork(target);
      for (const [kind, threads] of Object.entries(work.recovery)) {
        assert.deepStrictEqual(threads, [], kind);
      }
      assert.deepStrictEqual(work.limitRecovery, []);
      assert.equal(work.enabledScheduledTasks, 0);
      assert.equal(work.outboxRows, 0);
      assert.equal(work.wakeSettings, 0);
      assert.equal(work.openRuns, 0);
      // CoordinationWorkService.recover delivers only to coordinators that wake on a result.
      assert.equal(work.ownedWakeDeliveries, 0);
      assert.deepStrictEqual(
        yield* query(
          target,
          `SELECT a.assignment_id FROM orchestration_v2_coordination_assignments a
           JOIN orchestration_v2_coordination_settings s ON s.coordinator_thread_id = a.coordinator_thread_id
           WHERE s.wake_on_result = 1 AND a.completed_at IS NOT NULL AND a.delivered_at IS NULL`,
        ),
        [],
      );
      assert.deepStrictEqual(result.manifest.warnings, [
        "2 open source runs were interrupted in the copy.",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("is idempotent: a second run gives the same content", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* transfer(world);
      const first = readManifest(world.dev);
      const firstDigests = tableDigests(NodePath.join(world.dev, DATABASE));
      const firstSettings = NodeFS.readFileSync(NodePath.join(world.dev, "settings.json"), "utf8");

      const second = yield* transfer(world);
      assert.deepStrictEqual(stableManifest(second.manifest), stableManifest(first));
      assert.deepStrictEqual(tableDigests(NodePath.join(world.dev, DATABASE)), firstDigests);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(world.dev, "settings.json"), "utf8"),
        firstSettings,
      );
      assert.equal(first.run.previousTargetMigrationHead, second.manifest.migrationHead);
      assert.isString(second.backupPath);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses the same home, the live default home, busy databases and open runs", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const options = { sharedHome: world.sharedHome };
      const refusal = (input: Parameters<typeof runTransferHome>[0]) =>
        runTransferHome(input, options).pipe(
          Effect.flip,
          Effect.map(
            (error) =>
              error as {
                readonly reason?: string;
                readonly runIds?: ReadonlyArray<string>;
              },
          ),
        );

      assert.equal(
        (yield* refusal({ sourceHome: world.beta, targetHome: world.beta, allowOpenRuns: true }))
          .reason,
        "same-home",
      );
      assert.equal(
        (yield* refusal({
          sourceHome: world.beta,
          targetHome: world.sharedHome,
          allowOpenRuns: true,
        })).reason,
        "live-default-target",
      );
      assert.equal(
        (yield* refusal({
          sourceHome: world.beta,
          targetHome: NodePath.join(world.sharedHome, "userdata"),
          allowOpenRuns: true,
        })).reason,
        "live-default-target",
      );
      const open = yield* refusal({ sourceHome: world.beta, targetHome: world.dev });
      assert.equal(open.reason, "source-has-running-run");
      assert.isTrue((open.runIds ?? []).includes("run-thread-running"));

      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        NodePath.join(world.beta, "server-runtime.json"),
        JSON.stringify({ pid: process.pid }),
      );
      assert.equal(
        (yield* refusal({ sourceHome: world.beta, targetHome: world.dev, allowOpenRuns: true }))
          .reason,
        "source-in-use",
      );
      yield* fs.remove(NodePath.join(world.beta, "server-runtime.json"));
      yield* fs.writeFileString(
        NodePath.join(world.dev, "server-runtime.json"),
        JSON.stringify({ pid: process.pid }),
      );
      const before = hashTree(world.dev);
      assert.equal(
        (yield* refusal({ sourceHome: world.beta, targetHome: world.dev, allowOpenRuns: true }))
          .reason,
        "target-in-use",
      );
      assert.deepStrictEqual(hashTree(world.dev), before, "a refused run leaves the target alone");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses to start work a server would resume unless told to", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      // A finished subagent whose result was never handed to its parent is delivered on startup.
      yield* withDatabase(
        NodePath.join(world.beta, DATABASE),
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* insertThread(sql, {
            id: "thread-subagent",
            project: "project-b",
            updatedAt: "2026-08-05T00:00:00.000Z",
            run: { status: "completed" },
            payload: {
              lineage: {
                parentThreadId: "thread-coord",
                relationshipToParent: "subagent",
                rootThreadId: "thread-coord",
              },
              forkedFrom: { type: "node", nodeId: "node-x" },
            },
          });
        }),
      );
      const error = yield* transfer(world).pipe(Effect.flip);
      assert.equal((error as { reason?: string }).reason, "residual-startup-work");
      assert.include((error as Error).message, "subagent-results: thread-subagent");

      const allowed = yield* transfer(world, { allowResidualRecovery: true });
      assert.isTrue(
        allowed.manifest.warnings.some((warning) => warning.includes("subagent-results")),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("backs up the target and a rollback restores it byte for byte", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const before = hashTree(world.dev);
      const sourceBefore = hashTree(world.beta);

      const result = yield* transfer(world);
      assert.isString(result.backupPath);
      assert.deepStrictEqual(hashTree(NodePath.join(result.backupPath ?? "", "state")), before);
      assert.notDeepEqual(hashTree(world.dev), before);
      assert.deepStrictEqual(hashTree(world.beta), sourceBefore, "the source is never written");

      const restored = yield* rollbackTransferHome(result.backupPath ?? "", {
        sharedHome: world.sharedHome,
      });
      assert.deepStrictEqual(hashTree(world.dev), before);
      assert.isString(restored.replacedStateKeptAt);
      assert.isTrue(
        NodeFS.existsSync(
          NodePath.join(restored.replacedStateKeptAt ?? "", "transfer-manifest.json"),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a thread that exists only in the target when asked", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* transfer(world);
      const target = NodePath.join(world.dev, DATABASE);
      const dropped = yield* query(
        target,
        "SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-dev-only'",
      );
      assert.deepStrictEqual(dropped, [], "the default replaces the target's own threads");

      const world2 = yield* makeWorld();
      const counts = (db: string) =>
        query(
          db,
          `SELECT 'thread' AS kind, thread_id, '' AS run_key, item_count
             FROM orchestration_v2_projection_thread_item_counts WHERE thread_id = 'thread-dev-only'
           UNION ALL
           SELECT 'run', thread_id, run_key, item_count
             FROM orchestration_v2_projection_turn_item_counts WHERE thread_id = 'thread-dev-only'`,
        );
      const countsBefore = yield* counts(NodePath.join(world2.dev, DATABASE));
      assert.isAbove(countsBefore.length, 0);
      const result = yield* transfer(world2, { keepTargetOnlyThreads: true });
      assert.deepStrictEqual(result.manifest.keptTargetOnlyThreads, ["thread-dev-only"]);
      const kept = NodePath.join(world2.dev, DATABASE);
      assert.deepStrictEqual(yield* counts(kept), countsBefore);
      assert.deepStrictEqual(
        column(
          yield* query<{ thread_id: string }>(
            kept,
            "SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-dev-only'",
          ),
          "thread_id",
        ),
        ["thread-dev-only"],
      );
      assert.equal(
        (yield* query<{ n: number }>(
          kept,
          "SELECT COUNT(*) AS n FROM orchestration_v2_projection_messages WHERE thread_id = 'thread-dev-only'",
        ))[0]?.n,
        3,
      );
      assert.equal(
        (yield* query<{ title: string }>(
          kept,
          "SELECT title FROM projection_projects WHERE project_id = 'project-dev'",
        ))[0]?.title,
        "Dev only",
      );
      // Its running run was neutralized with everything else.
      assert.equal(
        (yield* query<{ status: string }>(
          kept,
          "SELECT status FROM orchestration_v2_projection_runs WHERE run_id = 'run-thread-dev-only'",
        ))[0]?.status,
        "interrupted",
      );
      const work = yield* startupWork(kept);
      assert.deepStrictEqual(work.limitRecovery, []);
      assert.deepStrictEqual(work.recovery["runtime"], []);

      // What was neutralized is counted per pass, so only the resulting content is compared.
      const again = yield* transfer(world2, { keepTargetOnlyThreads: true });
      assert.deepStrictEqual(
        Object.keys(again.manifest.tables).filter(
          (table) =>
            table !== "transfer_deferred_automation" &&
            again.manifest.tables[table]?.sha256 !== result.manifest.tables[table]?.sha256,
        ),
        [],
      );
      // A kept thread's earlier deferrals are not carried, since its live columns are already clear.
      assert.deepStrictEqual(
        again.manifest.keptTargetOnlyThreads,
        result.manifest.keptTargetOnlyThreads,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a dry run reports everything and writes nothing", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const targetBefore = hashTree(world.dev);
      const sourceBefore = hashTree(world.beta);

      const result = yield* transfer(world, { dryRun: true });
      assert.isTrue(result.manifest.run.dryRun);
      assert.isUndefined(result.backupPath);
      assert.isUndefined(result.manifestPath);
      assert.equal(result.manifest.tables["orchestration_v2_projection_threads"]?.rows, 7);
      assert.equal(result.manifest.attachments.files, 2);
      assert.deepStrictEqual(hashTree(world.dev), targetBefore);
      assert.deepStrictEqual(hashTree(world.beta), sourceBefore);
      assert.isFalse(NodeFS.existsSync(world.backups));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a transferred Claude thread resumes the same native session in its own directory",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* transfer(world);
        const target = NodePath.join(world.dev, DATABASE);

        // Read the thread's provider state from the transferred database, as the server would.
        const [row] = yield* query<{
          payload_json: string;
          last_run_ordinal: number;
          thread_id: string;
        }>(
          target,
          `SELECT payload_json, last_run_ordinal, thread_id FROM orchestration_v2_projection_provider_threads
         WHERE thread_id = 'thread-claude'`,
        );
        const [thread] = yield* query<{ payload_json: string }>(
          target,
          "SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = 'thread-claude'",
        );
        const cwd = JSON.parse(thread?.payload_json ?? "{}").worktreePath as string;
        assert.equal(cwd, claudeCwd);
        const transferred = yield* decodeProviderThread(row?.payload_json);
        assert.equal(transferred.nativeThreadRef?.nativeId, claudeNativeId);
        assert.equal(transferred.status, "idle");

        const fs = yield* FileSystem.FileSystem;
        const random = yield* SecureRandom.SecureRandom;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        // Both apps read the same Claude session store, so the transcript is already on disk.
        const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-transfer-" });
        const projectDir = NodePath.join(configDir, "projects", "-work-alpha-wt");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        yield* fs.writeFileString(
          NodePath.join(projectDir, `${claudeNativeId}.jsonl`),
          `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${claudeNativeId}"}\n`,
        );
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" });
        const fake = yield* makeFakeClaudeQueryRunner({ sessionId: claudeNativeId, manual: true });
        const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: { CLAUDE_CONFIG_DIR: configDir },
          attachmentsDir,
          fileSystem: fs,
          path: yield* Path.Path,
          random,
          idAllocator,
          queryRunner: fake.runner,
          resolveSettings: async () => ({ effective: {}, provenance: {}, sources: [] }),
          continuationRequests: { offer: () => Effect.void },
        });
        const modelSelection: ModelSelection = {
          instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-sonnet-4-6",
        };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
        const threadId = ThreadId.make("thread-claude");
        const harness = yield* AdapterHarness.open(adapter, {
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-after-transfer"),
          modelSelection,
          runtimePolicy,
          promptSuggestions: Effect.succeed(false),
          backgroundCompaction: Effect.succeed(false),
        });
        const appThread = yield* harness.ensureThread({
          threadId,
          title: "Title thread-claude",
          modelSelection,
          runtimePolicy,
        });
        // A new server session has no binding to the old one; the native reference is untouched.
        const providerThread = yield* harness.session.resumeThread({
          threadId,
          modelSelection,
          runtimePolicy,
          providerThread: { ...transferred, providerSessionId: null },
        });
        assert.equal(providerThread.nativeThreadRef?.nativeId, claudeNativeId);

        const ordinal = (row?.last_run_ordinal ?? 0) + 1;
        const attemptId = RunAttemptId.make("attempt-after-transfer");
        const now = yield* DateTime.now;
        yield* harness.session.startTurn({
          appThread: {
            ...appThread.appThread,
            updatedAt: now,
            activeProviderThreadId: providerThread.id,
          },
          threadId,
          runId: RunId.make("run-after-transfer"),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId,
          rootNodeId: NodeId.make("node-after-transfer"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-after-transfer"),
            text: "Continue where we left off",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        });
        const opened = fake.controller.latestOptions();
        assert.equal(opened?.resume, claudeNativeId);
        assert.isUndefined(opened?.sessionId);
        assert.equal(opened?.cwd, NodePath.resolve(claudeCwd));
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );
});
