import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { formatAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { makeTestAnalytics } from "../../../testkit/AnalyticsFixtures.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeTurnItem,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as CoordinationWorkService from "../../orchestration-v2/CoordinationWorkService.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorThreadMovedError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as ToolFailures from "../ToolFailures.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { McpAttachmentInput } from "./attachment/input.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import type { OrchestrationV2CoordinationAssignment } from "@t3tools/contracts/orchestrationV2";
import { CoordinationAssignmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";

const environmentId = EnvironmentId.make("mcp-core-environment");
const threadId = ThreadId.make("mcp-core-thread");
const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  sessionId = "session-1",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface CoreSupportOptions {
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly prefix?: string;
  readonly seedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  /** Provides the coordination work service the three coordination tools read at build time. */
  readonly coordinationWork?: CoordinationWorkService.CoordinationWorkServiceShape;
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

const seedThreadsLayer = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (shells.length === 0) return;
      const eventSink = yield* EventSink.EventSinkV2;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = shells.flatMap((shell, index) => {
        const threadEvent = threadCreatedEvent(
          `seed:core:thread:${index}`,
          McpToolAccessTestkit.idleThreadProjection(shell).thread,
        );
        if (shell.activeRunId === null) return [threadEvent];
        const run = makeRun(shell.id, shell.activeRunId, shell.createdAt, {
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          userMessageId: MessageId.make(`msg:core:${index}`),
          status: "running",
          startedAt: null,
        });
        return [threadEvent, runEvent(`seed:core:run:${index}`, "run.created", run)];
      });
      yield* eventSink.write({ events });
    }),
  );

const layerCoreSupport = (options: CoreSupportOptions = {}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    ...(options.adapterRegistry ? { adapterRegistry: options.adapterRegistry } : {}),
    prefix: options.prefix ?? "t3-mcp-core-",
    name: "mcp-core",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = seedThreadsLayer(options.seedThreads ?? []).pipe(
    Layer.provideMerge(layerBase),
  );
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              ...options.wrapThreads!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerScheduledTasks =
    options.wrapScheduledTasks === undefined
      ? Layer.empty
      : Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, (real) =>
            ScheduledTaskService.ScheduledTaskService.of({
              ...real,
              ...options.wrapScheduledTasks!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  return Layer.mergeAll(
    layerSupport,
    layerThreads,
    layerScheduledTasks,
    options.coordinationWork === undefined
      ? Layer.empty
      : Layer.succeed(CoordinationWorkService.CoordinationWorkService, options.coordinationWork),
    DocumentText.layer.pipe(Layer.provide(layerSupport)),
    FetchHttpClient.layer,
  );
};

const layerThreadServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

const layerOrchestratorServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const state of ["departed", "departing"] as const) {
    const moved = new OrchestratorThreadMovedError({
      commandId: command.commandId,
      threadId,
      label: "MacBook Pro",
      state,
    });
    expect(dispatchFailure(moved)).toMatchObject({
      code: "thread_not_sendable",
      message: moved.message,
    });
  }
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope, html?: string) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(html === undefined ? {} : { html }),
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("does not exist");
      // A blank html beside a path is not a second page.
      expect(yield* byPath(name, fullAccess, " "), name).toContain("does not exist");
      expect(yield* byPath(name, fullAccess, "<p>Hi</p>"), name).toContain("exactly one of");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      server
        .callTool({
          name,
          arguments: {
            html,
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const localImagePages = [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>">"/t3-missing-dir/private.png"</p>',
    ];
    for (const name of ["html_preview", "html_render"]) {
      for (const html of localImagePages) {
        expect(yield* withLocalImage(name, scope, html), `${name}: ${html}`).toContain(
          "Only full-access threads may pass a local image path",
        );
      }
    }
    expect(yield* withLocalImage("html_render", fullAccess, localImagePages[0]!)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-html-render-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId: RunId.make("mcp-core-run"),
              }),
              McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
                runtimeMode: "full-access",
                activeRunId: RunId.make("mcp-core-full-run"),
              }),
            ],
          }),
        ),
      ),
    ),
  ),
);

it.effect("reports the route and shape of failed thread reads without the supplied ids", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<Readonly<Record<string, unknown>>>();
    const analytics = makeTestAnalytics((event, properties) =>
      event === "mcp.tool.invoked" && properties
        ? Queue.offer(events, properties)
        : Effect.succeed(false),
    );
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const read = (args: Record<string, string>) =>
        server
          .callTool({ name: "t3_thread_read", arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.andThen(Queue.take(events)),
          );
      for (const [id, mode] of [
        [environmentId, "environment_id"],
        ["private", "missing_prefix"],
        ["t3-thread://v2/other/private", "thread_link"],
        ["private-unknown", "unknown"],
      ] as const) {
        const event = yield* read({ threadId: id });
        expect(event).toMatchObject({ delivery: "local", errorCode: "thread_not_found", mode });
        expect(JSON.stringify(event)).not.toMatch(/private|mcp-core-environment/);
      }
      expect(yield* read({ threadId })).toMatchObject({ outcome: "ok", delivery: "local" });
      for (const [id, mode] of [
        ["remote", "environment_id"],
        ["t3-thread://v2/remote/private", "thread_link"],
        ["private", "unknown"],
      ] as const) {
        const event = yield* read({ threadId: id, environmentId: "remote" });
        expect(event).toMatchObject({ delivery: "linked", errorCode: "thread_not_found", mode });
        expect(JSON.stringify(event)).not.toMatch(/private|remote/);
      }
    }).pipe(
      Effect.provide(
        McpHttpServer.layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(Layer.succeed(AnalyticsService.AnalyticsService, analytics)),
          Layer.provide(
            Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) => ({
                ...real,
                call: () =>
                  Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "thread_not_found",
                      message: "private peer response",
                    }),
                  ),
              })),
            ),
          ),
          Layer.provide(
            layerCoreSupport({
              seedThreads: [
                McpToolAccessTestkit.liveThreadShell(threadId),
                McpToolAccessTestkit.liveThreadShell(ThreadId.make("mcp:private")),
              ],
            }),
          ),
        ),
      ),
    );
  }),
);

it.effect("only the invocation event distinguishes an HTML preview install failure", () => {
  const recorded = Deferred.makeUnsafe<Readonly<Record<string, unknown>>>();
  const error = new PreviewBrowser.PreviewBrowserInstallError({
    detail: "Cannot write /private/browser.",
    cause: new Error("https://private.invalid/download"),
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const feedback = yield* ToolFailures.ToolFailures;
    const result = yield* server
      .callTool({
        name: "html_preview",
        arguments: { html: "<p>Private page</p>" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: error.message }]);
    const event = yield* Deferred.await(recorded);
    expect(event.errorCode).toBe("orchestration_error_local_browser_install_failed");
    expect(JSON.stringify(event)).not.toMatch(/private/i);
    expect(feedback.latest(threadId, "html_preview", yield* Clock.currentTimeMillis)).toBe(
      "orchestration_error",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(ToolFailures.layer),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            makeTestAnalytics((event, properties) =>
              event === "mcp.tool.invoked" && properties
                ? Deferred.succeed(recorded, properties)
                : Effect.succeed(false),
            ),
          ),
        ),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(
          Layer.succeed(PreviewBrowser.PreviewBrowser, {
            executable: Effect.fail(error),
            installed: Effect.succeedNone,
          }),
        ),
        Layer.provide(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
          }),
        ),
      ),
    ),
  );
});

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(
          layerCoreSupport({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
        ),
      ),
    ),
  ),
);

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("snoozes a thread indefinitely when an agent gives no wake time", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "snooze" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.content).toEqual([
      { type: "text", text: expect.not.stringContaining("snooze requires snoozedUntil") },
    ]);
    expect(dispatched).toMatchObject([
      { type: "thread.snooze", snoozedUntil: "9999-12-31T23:59:59.000Z" },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: () => Effect.die(new Error("private-storage-path")),
        }),
      }),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

it.effect(
  "a client caller targets any thread within its ceiling and cannot act as a thread",
  () => {
    const otherThreadId = ThreadId.make("other-project-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
      expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

      const pinned = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("auto"),
      );
      expect(pinned.isError).toBe(false);
      expect(pinned.structuredContent).toMatchObject({ sequence: expect.any(Number) });

      const aboveCeiling = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("approval-required"),
      );
      expect(declaredFailure(aboveCeiling)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const forked = yield* call(
        "t3_thread_transfer",
        { action: "fork", sourcePoint: { type: "latest_stable" } },
        clientScope("auto"),
      );
      expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
    }).pipe(
      Effect.provide(
        layerThreadServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
              projectId: ProjectId.make("other-project"),
            },
          ],
        }),
      ),
    );
  },
);

it.effect("a read-only client reads threads and is refused every write before it runs", () => {
  const otherThreadId = ThreadId.make("other-project-thread");
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: otherThreadId,
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
            projectId: ProjectId.make("other-project"),
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("only a full-access client may change a thread's own agent mode", () => {
  const agentThreadId = ThreadId.make("agent-thread");
  const picks: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: agentThreadId,
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(agentThreadId, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              activeRunId: null,
            }),
            projectId: ProjectId.make("project"),
            providerInstanceId: ProviderInstanceId.make("acp-agent"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("acp-agent"),
              model: "default",
              options: [{ id: "_t3/session-mode", value: "ask" }],
            },
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            "modelSelection" in command
              ? Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7, storedEvents: [] };
                })
              : real.dispatch(command),
        }),
      }),
    ),
  );
});

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorServer())),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: ProjectId.make("project-a"),
    threadId: null,
    sendMode: "queue",
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: {
      type: "worktree",
      baseRef: GitRefName.make("main"),
      startFromOrigin: true,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () => {
  const upserts: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const steering = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      sendMode: "auto",
    });
    // Stored for when the task binds a thread; a new thread per run has no turn to steer.
    expect(upserts.at(-1)).toMatchObject({ sendMode: "auto" });
    expect(steering.structuredContent).toMatchObject({ sendMode: "queue" });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        wrapScheduledTasks: () => ({
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.sync(() => {
              upserts.push(input);
              const base = scheduledTask(input.id ?? "task-auto", "auto");
              return {
                task: {
                  ...base,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
                  ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
                  ...(input.workspaceStrategy === undefined
                    ? {}
                    : { workspaceStrategy: input.workspaceStrategy }),
                  ...(input.modelSelection === undefined
                    ? {}
                    : { modelSelection: input.modelSelection }),
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                },
              };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  { toolName: "t3_thread_interrupt", args: {} },
  { toolName: "t3_thread_force_stop", args: { runId: "run:active" } },
  { toolName: "t3_workflow_stop", args: { subagentId: "workflow-coordinator" } },
])(
  "a caller cannot use $toolName on a thread that runs above its own modes",
  ({ toolName, args }) => {
    const targetThreadId = ThreadId.make("full-access-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: targetThreadId,
            ...args,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(targetThreadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: null,
              }),
              projectId: ProjectId.make("project-a"),
            },
          ],
          wrapThreads: () => ({
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            forceStopThread: () => Effect.die("force stop must not dispatch above the ceiling"),
          }),
        }),
      ),
    );
  },
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const analytics: { code?: string } = {};
      const missing = yield* callWait(["missing"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
      expect(analytics.code).toBe("task_not_found");
      const finished = yield* callWait(["finished"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      // The agent reads the same failure either way; only analytics tells the two apart.
      expect(declaredFailure(finished)).toEqual(declaredFailure(missing));
      expect(analytics.code).toBe("task_not_found_finished");
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
          wrapThreads: () => ({
            awaitBackgroundTasks: ({ threadId, taskIds }) =>
              taskIds.includes("checks")
                ? Effect.succeed({ matched: taskIds, unmatched: [] })
                : Effect.fail(
                    new ThreadManagement.ThreadManagementBackgroundWaitError({
                      threadId,
                      reason: "unmatched",
                      ...(taskIds.includes("finished")
                        ? { unmatchedKind: "finished" as const }
                        : {}),
                    }),
                  ),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const workflowThreadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(workflowThreadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: workflowThreadId,
    sourceItemId: itemId,
    item: makeTurnItem(workflowThreadId, itemId, shell.updatedAt, {
      type: "subagent",
      runId: shell.activeRunId,
      nodeId: subagentId,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    }),
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const callerScope = clientScope("full-access");
    const read = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId: workflowThreadId, view: "activity" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId: workflowThreadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...callerScope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(callerScope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () => {
  const otherThreadId = ThreadId.make("other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: otherThreadId },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-1"),
              }),
              McpToolAccessTestkit.liveThreadShell(otherThreadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-2"),
              }),
            ],
          }),
        ),
      ),
    ),
  );
});

// Coordination tools: an agent unlinks only its own links, assigns only to threads directly
// under it, and reads only its own work. The shells below are stubbed, so no projection is seeded.
const coordinatorId = threadId;
const childId = ThreadId.make("acme-invoice-parser");
const siblingId = ThreadId.make("acme-reports");
const bossId = ThreadId.make("acme-overall-coordinator");

const underCoordinator = (
  shell: OrchestrationV2ThreadShell,
  coordinatorThreadId: ThreadId,
): OrchestrationV2ThreadShell => ({
  ...shell,
  coordination: {
    coordinatorThreadId,
    setAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
  },
});

const assignmentRow = (
  id: string,
  overrides: Partial<OrchestrationV2CoordinationAssignment> = {},
): OrchestrationV2CoordinationAssignment => ({
  id: CoordinationAssignmentId.make(id),
  coordinatorThreadId: coordinatorId,
  childThreadId: childId,
  instructions: "Draft the Acme invoice parser",
  status: "completed",
  createdBy: { actor: "agent", threadId: coordinatorId },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:05:00.000Z",
  childRunId: null,
  result: { text: "Parser drafted", truncated: false },
  completedAt: "2026-01-01T00:05:00.000Z",
  deliveredAt: null,
  acknowledgedAt: null,
  ...overrides,
});

const coordinationHarness = (input: {
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** The durable record: coordinator to the threads under it. */
  readonly coordinated?: Readonly<Record<string, ReadonlyArray<ThreadId>>>;
  readonly assignments?: ReadonlyArray<OrchestrationV2CoordinationAssignment>;
  readonly wakeOnResult?: boolean;
  readonly dispatchFails?: boolean;
}) => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const assigned: Array<
    Parameters<CoordinationWorkService.CoordinationWorkServiceShape["assign"]>[0]
  > = [];
  const acknowledged: Array<ReadonlyArray<CoordinationAssignmentId>> = [];
  const work: CoordinationWorkService.CoordinationWorkServiceShape = {
    getWork: () =>
      Effect.succeed({
        assignments: input.assignments ?? [],
        settings: { coordinatorThreadId: coordinatorId, wakeOnResult: input.wakeOnResult ?? false },
        truncated: false,
      }),
    assign: (assignInput) =>
      Effect.sync(() => {
        assigned.push(assignInput);
        return assignmentRow(assignInput.assignmentId, {
          childThreadId: assignInput.childThreadId,
          instructions: assignInput.instructions,
          status: "queued",
          result: null,
          completedAt: null,
        });
      }),
    readAssignments: (ids) =>
      Effect.succeed((input.assignments ?? []).filter((assignment) => ids.includes(assignment.id))),
    unreadWork: (coordinator, limit) => {
      const unread = (input.assignments ?? []).filter(
        (assignment) =>
          assignment.coordinatorThreadId === coordinator &&
          assignment.status !== "queued" &&
          assignment.status !== "running" &&
          assignment.acknowledgedAt === null,
      );
      return Effect.succeed({ assignments: unread.slice(0, limit), total: unread.length });
    },
    cancel: () => Effect.succeed([]),
    setSettings: Effect.succeed,
    deliverResults: () => Effect.succeed([]),
    acknowledgeResults: (ids) =>
      Effect.sync(() => {
        acknowledged.push(ids);
        return (input.assignments ?? [])
          .filter((assignment) => ids.includes(assignment.id))
          .map((assignment) => ({ ...assignment, acknowledgedAt: "2026-01-01T01:00:00.000Z" }));
      }),
  };
  const wrapThreads: NonNullable<CoreSupportOptions["wrapThreads"]> = () => ({
    getThreadShell: (id) => Effect.succeed(input.shells.find((shell) => shell.id === id) ?? null),
    getCoordinatedThreadIds: (coordinator) =>
      Effect.succeed(input.coordinated?.[coordinator] ?? []),
    dispatch: (command) =>
      input.dispatchFails === true
        ? Effect.fail(
            new OrchestratorCommandRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Coordination would nest deeper than 3 levels.",
            }),
          )
        : Effect.sync(() => {
            dispatched.push(command);
            return { sequence: dispatched.length, storedEvents: [] };
          }),
  });
  const layer = layerOrchestratorServer({ coordinationWork: work, wrapThreads });
  const call = (name: string, args: Record<string, unknown>) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      return yield* server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    });
  return { layer, call, dispatched, assigned, acknowledged, work, wrapThreads };
};

const coordinatorShell = McpToolAccessTestkit.liveThreadShell(coordinatorId);
const childShell = McpToolAccessTestkit.liveThreadShell(childId, { activeRunId: null });

it.effect("t3_thread_coordinate refuses to link and points the agent to the user", () => {
  const harness = coordinationHarness({ shells: [coordinatorShell, childShell] });
  return Effect.gen(function* () {
    for (const args of [
      { action: "link", threadId: childId, coordinatorThreadId: coordinatorId },
      { action: "link", threadId: coordinatorId, coordinatorThreadId: bossId },
    ]) {
      const refused = declaredFailure(yield* harness.call("t3_thread_coordinate", args));
      expect(refused).toMatchObject({ code: "capability_denied" });
      expect(refused.message).toContain("Coordinate under");
      expect(refused.message).toContain("`coordinate: true`");
    }
    expect(harness.dispatched).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_thread_coordinate unlinks a thread the caller coordinates, as the agent", () => {
  const harness = coordinationHarness({
    shells: [coordinatorShell, underCoordinator(childShell, coordinatorId)],
    coordinated: { [coordinatorId]: [childId] },
  });
  return Effect.gen(function* () {
    const first = yield* harness.call("t3_thread_coordinate", {
      action: "unlink",
      threadId: childId,
    });
    expect(first.structuredContent).toEqual({
      threadId: childId,
      coordinatorThreadId: null,
      changed: true,
    });
    yield* harness.call("t3_thread_coordinate", { action: "unlink", threadId: childId });
    expect(harness.dispatched[0]).toMatchObject({
      type: "thread.coordination.apply",
      changes: [
        {
          threadId: childId,
          coordinatorThreadId: null,
          expectedCoordinatorThreadId: coordinatorId,
        },
      ],
      setBy: { actor: "agent", threadId: coordinatorId },
    });
    // The same call from the same state is the same command, so a retry replays.
    expect(harness.dispatched[1]?.commandId).toBe(harness.dispatched[0]?.commandId);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_thread_coordinate unlinks the caller from its own coordinator", () => {
  const harness = coordinationHarness({
    shells: [underCoordinator(coordinatorShell, bossId)],
    coordinated: { [bossId]: [coordinatorId] },
  });
  return Effect.gen(function* () {
    const result = yield* harness.call("t3_thread_coordinate", {
      action: "unlink",
      threadId: coordinatorId,
    });
    expect(result.structuredContent).toMatchObject({ changed: true });
    expect(harness.dispatched[0]).toMatchObject({
      threadId: coordinatorId,
      changes: [{ coordinatorThreadId: null, expectedCoordinatorThreadId: bossId }],
    });
    const wrong = yield* harness.call("t3_thread_coordinate", {
      action: "unlink",
      threadId: coordinatorId,
      coordinatorThreadId: siblingId,
    });
    expect(declaredFailure(wrong)).toMatchObject({ code: "invalid_request" });
    expect(harness.dispatched).toHaveLength(1);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_thread_coordinate leaves another coordinator's thread alone", () => {
  const harness = coordinationHarness({
    shells: [
      coordinatorShell,
      underCoordinator(childShell, bossId),
      McpToolAccessTestkit.liveThreadShell(siblingId),
    ],
    coordinated: { [bossId]: [childId] },
  });
  return Effect.gen(function* () {
    const refused = yield* harness.call("t3_thread_coordinate", {
      action: "unlink",
      threadId: childId,
    });
    expect(declaredFailure(refused)).toMatchObject({ code: "capability_denied" });
    const loose = yield* harness.call("t3_thread_coordinate", {
      action: "unlink",
      threadId: siblingId,
    });
    expect(loose.structuredContent).toEqual({
      threadId: siblingId,
      coordinatorThreadId: null,
      changed: false,
    });
    expect(harness.dispatched).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("coordination tools refuse a linked environment target", () => {
  const harness = coordinationHarness({
    shells: [coordinatorShell, underCoordinator(childShell, coordinatorId)],
    coordinated: { [coordinatorId]: [childId] },
  });
  return Effect.gen(function* () {
    const calls = [
      ["t3_thread_coordinate", { action: "unlink", threadId: childId }],
      ["t3_coordination_assign", { threadId: childId, instructions: "Write the parser" }],
      ["t3_coordination_results", { action: "list" }],
    ] as const;
    for (const [name, args] of calls) {
      const refused = yield* harness.call(name, { ...args, environmentId: "environment-remote" });
      expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });
      expect(declaredFailure(refused).message).toContain("one environment");
    }
    expect(harness.dispatched).toEqual([]);
    expect(harness.assigned).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_coordination_assign assigns to a direct child and retries by assignment id", () => {
  const harness = coordinationHarness({
    shells: [coordinatorShell, underCoordinator(childShell, coordinatorId)],
    coordinated: { [coordinatorId]: [childId] },
  });
  return Effect.gen(function* () {
    const args = {
      threadId: childId,
      instructions: "Draft the Acme invoice parser",
      assignmentId: "acme-parser-1",
    };
    const first = yield* harness.call("t3_coordination_assign", args);
    expect(first.structuredContent).toMatchObject({
      assignment: {
        assignmentId: "acme-parser-1",
        role: "coordinator",
        childThreadId: childId,
        status: "queued",
        unread: false,
      },
    });
    yield* harness.call("t3_coordination_assign", args);
    expect(harness.assigned).toHaveLength(2);
    expect(harness.assigned[1]).toEqual(harness.assigned[0]);
    expect(harness.assigned[0]).toMatchObject({
      assignmentId: "acme-parser-1",
      coordinatorThreadId: coordinatorId,
      childThreadId: childId,
      createdBy: { actor: "agent", threadId: coordinatorId },
    });
    // With no id, each call is its own assignment.
    const { assignmentId: _retryKey, ...unkeyed } = args;
    yield* harness.call("t3_coordination_assign", unkeyed);
    yield* harness.call("t3_coordination_assign", unkeyed);
    expect(new Set(harness.assigned.slice(2).map((entry) => entry.assignmentId)).size).toBe(2);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_coordination_assign refuses a thread that is not directly under the caller", () => {
  const harness = coordinationHarness({
    shells: [
      coordinatorShell,
      underCoordinator(childShell, bossId),
      McpToolAccessTestkit.liveThreadShell(siblingId, { activeRunId: null }),
    ],
    coordinated: { [bossId]: [childId] },
  });
  return Effect.gen(function* () {
    for (const [target, code] of [
      [childId, "capability_denied"],
      [siblingId, "capability_denied"],
      [coordinatorId, "invalid_request"],
    ] as const) {
      const refused = yield* harness.call("t3_coordination_assign", {
        threadId: target,
        instructions: "Write the parser",
      });
      expect(declaredFailure(refused)).toMatchObject({ code });
    }
    expect(harness.assigned).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_coordination_assign holds the child to the limits of t3_thread_send", () => {
  const harness = coordinationHarness({
    shells: [
      McpToolAccessTestkit.liveThreadShell(coordinatorId, { runtimeMode: "approval-required" }),
      underCoordinator(
        McpToolAccessTestkit.liveThreadShell(childId, {
          runtimeMode: "full-access",
          activeRunId: null,
        }),
        coordinatorId,
      ),
    ],
    coordinated: { [coordinatorId]: [childId] },
  });
  return Effect.gen(function* () {
    const refused = yield* harness.call("t3_coordination_assign", {
      threadId: childId,
      instructions: "Write the parser",
    });
    expect(declaredFailure(refused)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(harness.assigned).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "t3_coordination_results lists only the caller's work and acknowledges only its own",
  () => {
    const unreadMine = assignmentRow("unread-mine");
    const readMine = assignmentRow("read-mine", { acknowledgedAt: "2026-01-01T00:10:00.000Z" });
    const running = assignmentRow("running-mine", {
      status: "running",
      result: null,
      completedAt: null,
    });
    const givenToMe = assignmentRow("given-to-me", {
      coordinatorThreadId: bossId,
      childThreadId: coordinatorId,
    });
    const stranger = assignmentRow("stranger", {
      coordinatorThreadId: bossId,
      childThreadId: siblingId,
    });
    const harness = coordinationHarness({
      shells: [coordinatorShell],
      assignments: [unreadMine, readMine, running, givenToMe, stranger],
      wakeOnResult: true,
    });
    return Effect.gen(function* () {
      const all = yield* harness.call("t3_coordination_results", { action: "list" });
      expect(
        (
          all.structuredContent as {
            assignments: ReadonlyArray<{ assignmentId: string; role: string; unread: boolean }>;
          }
        ).assignments.map((item) => [item.assignmentId, item.role, item.unread]),
      ).toEqual([
        ["unread-mine", "coordinator", true],
        ["read-mine", "coordinator", false],
        ["running-mine", "coordinator", false],
        ["given-to-me", "child", false],
      ]);
      expect(all.structuredContent).toMatchObject({
        total: 4,
        truncated: false,
        wakeOnResult: true,
      });
      const unread = yield* harness.call("t3_coordination_results", {
        action: "list",
        unreadOnly: true,
      });
      expect(
        (
          unread.structuredContent as { assignments: ReadonlyArray<{ assignmentId: string }> }
        ).assignments.map((item) => item.assignmentId),
      ).toEqual(["unread-mine"]);
      const limited = yield* harness.call("t3_coordination_results", { action: "list", limit: 1 });
      expect(limited.structuredContent).toMatchObject({ total: 4, truncated: true });

      for (const ids of [
        ["given-to-me"],
        ["running-mine"],
        ["stranger"],
        ["unread-mine", "stranger"],
      ]) {
        const refused = yield* harness.call("t3_coordination_results", {
          action: "acknowledge",
          assignmentIds: ids,
        });
        expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });
      }
      const missing = yield* harness.call("t3_coordination_results", { action: "acknowledge" });
      expect(declaredFailure(missing)).toMatchObject({ code: "invalid_request" });
      expect(harness.acknowledged).toEqual([]);

      const done = yield* harness.call("t3_coordination_results", {
        action: "acknowledge",
        assignmentIds: ["unread-mine"],
      });
      expect(harness.acknowledged).toEqual([["unread-mine"]]);
      expect(done.structuredContent).toMatchObject({
        action: "acknowledge",
        assignments: [{ assignmentId: "unread-mine", unread: false }],
      });
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("t3_coordination_assign refuses an archived child", () => {
  const harness = coordinationHarness({
    shells: [
      coordinatorShell,
      underCoordinator(
        { ...childShell, archivedAt: DateTime.makeUnsafe("2026-01-03T00:00:00.000Z") },
        coordinatorId,
      ),
    ],
    coordinated: { [coordinatorId]: [childId] },
  });
  return Effect.gen(function* () {
    const refused = yield* harness.call("t3_coordination_assign", {
      threadId: childId,
      instructions: "Write the parser",
    });
    expect(declaredFailure(refused)).toMatchObject({ code: "thread_not_sendable" });
    expect(declaredFailure(refused).message).toContain("archived");
    expect(harness.assigned).toEqual([]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("t3_coordination_results reads ids and unread counts past the work window", () => {
  const many = Array.from({ length: 250 }, (_, index) =>
    assignmentRow(`bulk-${String(index).padStart(3, "0")}`),
  );
  const window = many.slice(0, 200);
  const harness = coordinationHarness({
    shells: [coordinatorShell],
    assignments: many,
  });
  // `getWork` only ever shows the newest 200; the rest must come from the id and unread reads.
  const windowed = {
    ...harness.work,
    getWork: () =>
      Effect.succeed({
        assignments: window,
        settings: { coordinatorThreadId: coordinatorId, wakeOnResult: false },
        truncated: true,
      }),
  };
  const layer = layerOrchestratorServer({
    coordinationWork: windowed,
    wrapThreads: harness.wrapThreads,
  });
  return Effect.gen(function* () {
    const unread = yield* harness.call("t3_coordination_results", {
      action: "list",
      unreadOnly: true,
      limit: 5,
    });
    expect(unread.structuredContent).toMatchObject({ total: 250, truncated: true });
    const late = yield* harness.call("t3_coordination_results", {
      action: "acknowledge",
      assignmentIds: ["bulk-249"],
    });
    expect(late.structuredContent).toMatchObject({
      assignments: [{ assignmentId: "bulk-249", unread: false }],
    });
    expect(harness.acknowledged).toEqual([["bulk-249"]]);
  }).pipe(Effect.provide(layer));
});

it.effect("the coordination tools say so when the server has no coordination work", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_coordination_results", arguments: { action: "list" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "orchestration_error" });
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

it.effect("replays an attachment send after the client loses the reply", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation = clientScope("full-access"),
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const upload = { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    const input = {
      threadId,
      clientRequestId: "lost-reply",
      message: "Check this",
      attachments: [{ ...upload, id: attachmentId }],
    };
    const send = (args: Record<string, unknown>, caller = clientScope("full-access")) =>
      call("t3_thread_send_attachments", args, caller);
    const [original, concurrent] = yield* Effect.all([send(input), send(input)], {
      concurrency: 2,
    });
    expect(original.isError).toBe(false);
    expect(concurrent.structuredContent).toEqual(original.structuredContent);
    expect((yield* call("t3_attachment_discard", { attachmentId })).isError).toBe(false);

    const retry = yield* send(input);
    expect(retry.structuredContent).toEqual(original.structuredContent);
    expect(declaredFailure(yield* send(input, clientScope("approval-required")))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(declaredFailure(yield* send({ ...input, message: "Different" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(
      declaredFailure(
        yield* send({
          ...input,
          attachments: [{ ...upload, id: attachmentId, name: "other.png" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    const records = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.messages).toHaveLength(1);
    expect(records.runs).toHaveLength(1);
    expect(retry.structuredContent).toMatchObject({
      threadId,
      messageId: records.messages[0]!.id,
      runId: records.runs[0]!.id,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toHaveLength(1);

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.turn).toMatchObject({
      runId: records.runs[0]!.id,
      message: {
        messageId: records.messages[0]!.id,
        attachments: records.messages[0]!.attachments,
      },
    });

    const fresh = {
      threadId,
      message: input.message,
      attachments: records.messages[0]!.attachments,
    };
    const other = clientScope("full-access", "other");
    expect((yield* send({ ...fresh, clientRequestId: input.clientRequestId }, other)).isError).toBe(
      false,
    );
    expect((yield* send({ ...fresh, clientRequestId: "next" })).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    const after = yield* threads.getThreadRecords(threadId, ["messages"]);
    expect(after.messages.filter((message) => message.createdBy === "agent")).toHaveLength(5);

    // A send dispatch rejected replays that rejection on a retry with the same key.
    const quote = `[Assistant quote](${formatAssistantCitationHref({
      version: 1,
      environmentId,
      threadId,
      messageId: MessageId.make("mcp-core-quoted"),
      text: "quoted",
      start: 0,
      end: 6,
      prefix: "",
      suffix: "",
    })})`;
    const tooLongPrepared = yield* call("t3_attachment_prepare_upload", { upload });
    const tooLongId = (tooLongPrepared.structuredContent as { readonly attachmentId: string })
      .attachmentId;
    yield* fs.writeFile(path.join(config.attachmentsDir, `${tooLongId}.png`), new Uint8Array(4));
    const tooLong = {
      threadId,
      clientRequestId: "too-long",
      message: quote + "x".repeat(120_000 - quote.length),
      attachments: [{ ...upload, id: tooLongId }],
    };
    const rejected = declaredFailure(yield* send(tooLong));
    expect(rejected).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("after expanding quotes"),
    });
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
    expect((yield* call("t3_attachment_discard", { attachmentId: tooLongId })).isError).toBe(false);
    expect(declaredFailure(yield* send(tooLong))).toEqual(rejected);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    ),
  );
});
