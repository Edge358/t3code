import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as EventStore from "./EventStore.ts";
import * as ThreadResourceCleanup from "./ThreadResourceCleanup.ts";
import { ResourceCleanupError, ResourceCleanupService } from "./ResourceCleanupService.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderSessionId,
  ThreadId,
  RunId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Option from "effect/Option";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";

it.effect.each([
  "partial",
  "shared",
  "shared-partial",
  "absent",
  "unsupported",
  "never-started",
  "restart",
  "worker-failed",
  "side-chat",
  "side-chat-partial",
  "side-chat-double-delete",
  "side-chat-independent",
  "side-chat-independent-failed",
  "side-chat-independent-pending",
  "side-chat-independent-no-parent-history",
  "detached-session",
  "busy-session",
  "subagent-descendants",
  "cleanup-failure",
  "device-cleanup-failure",
  "legacy-sweep",
] as const)(
  "persists a mixed-provider deletion and handles %s without losing retry references",
  (scenario) => {
    const calls: string[] = [];
    const cleanupCalls: string[] = [];
    let failCleanup = scenario === "cleanup-failure";
    let failDevices = false;
    const deviceCleanupLayer = Layer.succeed(ResourceCleanupService, {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupAttachments: () => Effect.void,
      cleanupDevices: () =>
        Effect.suspend(() => {
          cleanupCalls.push("devices");
          return failDevices
            ? Effect.fail(
                new ResourceCleanupError({ operation: "device", cause: "locked fixture" }),
              )
            : Effect.void;
        }),
    });
    const cleanupLayer = Layer.succeed(ThreadResourceCleanup.ThreadResourceCleanup, {
      cleanupCheckpoints: () =>
        Effect.sync(() => {
          cleanupCalls.push("checkpoints");
        }),
      cleanupLogs: () =>
        Effect.suspend(() => {
          cleanupCalls.push("logs");
          return failCleanup
            ? Effect.fail(new ResourceCleanupError({ operation: "logs", cause: "locked fixture" }))
            : Effect.void;
        }),
    });
    const liveSessionId = ProviderSessionId.make("detached-writer-session");
    let writerOpen = false;
    let failClaude =
      scenario === "partial" ||
      scenario === "shared-partial" ||
      scenario === "side-chat-partial" ||
      scenario === "side-chat-independent-failed";
    const hasSideChat =
      scenario.startsWith("side-chat") ||
      scenario === "subagent-descendants" ||
      scenario === "legacy-sweep";
    const independentChild = scenario.startsWith("side-chat-independent");
    const adapters = ["codex", "claudeAgent", "other"].map((name) => {
      const driver = ProviderDriverKind.make(name);
      const instanceId = ProviderInstanceId.make(name);
      return ProviderAdapter.ProviderAdapterV2.of({
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            if (input.providerSessionId === liveSessionId) {
              writerOpen = true;
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  writerOpen = false;
                }),
              );
            }
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: process.cwd(),
                model: "test",
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.never,
              deleteThreadHistory: ({
                providerThread,
              }: {
                providerThread: OrchestrationV2ProviderThread;
              }) =>
                Effect.gen(function* () {
                  const id = providerThread.nativeThreadRef!.nativeId!;
                  calls.push(id);
                  if (name === "codex" && writerOpen)
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "Native history still has an active writer.",
                    });
                  if (
                    name === "claudeAgent" &&
                    failClaude &&
                    (scenario !== "side-chat-independent-failed" || id === "child-history")
                  )
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "Synthetic provider failure.",
                    });
                  return scenario === "absent" ? ("absent" as const) : ("deleted" as const);
                }),
            } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
          }),
      });
    });
    const db = SqlitePersistence.layerMemory;
    const layer = Layer.mergeAll(
      db,
      ProjectionReplay.layer.pipe(
        Layer.provide(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
        Layer.provide(db),
      ),
      EffectOutbox.layer.pipe(Layer.provide(db)),
      ProjectionStore.layer.pipe(Layer.provide(db)),
      ProjectionMaintenance.layer.pipe(Layer.provide(db)),
      ProviderReplayHarness.layerWithRegistry(
        { name: `history-delete-${scenario}` },
        ProviderAdapterRegistry.layerFromAdapters(adapters),
        { databaseLayer: db, runEffectWorker: false },
      ).pipe(Layer.provide(Layer.merge(cleanupLayer, deviceCleanupLayer))),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const target = ThreadId.make("target");
      const neighbor = ThreadId.make("neighbor");
      const create = Effect.fn("test.createHistoryThread")(function* (threadId: ThreadId) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("project"),
          title: threadId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });
      });
      yield* create(target);
      yield* create(neighbor);
      const childId = ThreadId.make("side-chat");
      if (hasSideChat && scenario !== "subagent-descendants" && scenario !== "legacy-sweep")
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork-side-chat"),
          sourceThreadId: target,
          targetThreadId: childId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });

      if (scenario === "subagent-descendants" || scenario === "legacy-sweep") {
        for (const [id, parent] of [
          [childId, target],
          [ThreadId.make("grandchild"), childId],
        ] as const) {
          yield* create(id);
          const thread = yield* projections.getThread(id);
          yield* events.write({
            events: [
              {
                id: EventId.make(`lineage:${id}`),
                type: "thread.metadata-updated",
                threadId: id,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...thread,
                  lineage: {
                    parentThreadId: parent,
                    rootThreadId: target,
                    relationshipToParent: "subagent",
                  },
                },
              },
            ],
          });
        }
      }

      const now = yield* DateTime.now;
      const message = {
        id: MessageId.make("purge-message"),
        threadId: target,
        createdBy: "user" as const,
        creationSource: "web" as const,
        runId: null,
        nodeId: null,
        role: "user" as const,
        text: "uniquedeletionphrase verify removal",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      };
      yield* events.write({
        events: [
          {
            id: EventId.make("purge-message-event"),
            type: "message.updated",
            threadId: target,
            occurredAt: now,
            payload: message,
          },
        ],
      });
      yield* sql`INSERT INTO mcp_app_model_context (thread_id, item_id, server, tool, text, updated_at)
        VALUES (${target}, 'item', 'server', 'tool', 'uniquedeletionphrase', '2026-11-01')`;
      // Feedback reports and workflow steps quote the conversation outside the projection tables.
      for (const threadId of [target, neighbor]) {
        yield* sql`INSERT INTO agent_feedback
          (id, thread_id, created_at, kind, subject, expected, actual, workaround, trace, source)
          VALUES (${`feedback:${threadId}`}, ${threadId}, '2026-11-01', 'bug', 'uniquedeletionphrase',
            'expected', 'actual', 'workaround', 'uniquedeletionphrase trace', 'agent')`;
        yield* sql`INSERT INTO workflow_steps
          (run_id, name, kind, status, detail, thread_id, started_at, result_json, said)
          VALUES ('workflow-run', ${`step:${threadId}`}, 'agent', 'done', 'uniquedeletionphrase',
            ${threadId}, '2026-11-01', '{"text":"uniquedeletionphrase"}', 'uniquedeletionphrase')`;
      }
      assert.lengthOf(
        yield* sql`SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'uniquedeletionphrase'`,
        1,
      );
      const addNative = Effect.fn("test.addNativeHistory")(function* (
        threadId: ThreadId,
        id: string,
        driverName: string,
        nativeId: string | null = id,
      ) {
        const driver = ProviderDriverKind.make(driverName);
        const payload: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make(id),
          driver,
          providerInstanceId: ProviderInstanceId.make(driverName),
          providerSessionId:
            ((scenario === "detached-session" && threadId === target) ||
              scenario === "busy-session") &&
            driverName === "codex"
              ? liveSessionId
              : null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: nativeId === null ? null : { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        yield* events.write({
          events: [
            {
              id: EventId.make(`event:${id}`),
              type: "provider-thread.updated",
              threadId,
              driver,
              providerInstanceId: payload.providerInstanceId,
              occurredAt: now,
              payload,
            },
          ],
        });
      });
      if (scenario !== "side-chat-independent-no-parent-history") {
        yield* addNative(target, "codex-first", "codex");
        yield* addNative(target, "claude", "claudeAgent");
        yield* addNative(target, "codex-return", "codex");
      }
      yield* addNative(
        neighbor,
        "neighbor-history",
        "codex",
        scenario.startsWith("shared") ? "codex-first" : "unrelated",
      );
      if (scenario === "unsupported") yield* addNative(target, "other-history", "other");
      // A provider that failed before reporting a history ID left nothing recorded to remove.
      if (scenario === "never-started")
        yield* addNative(target, "codex-never-started", "codex", null);
      if (hasSideChat) yield* addNative(ThreadId.make("side-chat"), "child-history", "claudeAgent");
      for (const type of ["thread.settle", "thread.archive", "thread.unarchive"] as const) {
        yield* orchestrator.dispatch({ type, commandId: CommandId.make(type), threadId: target });
        yield* worker.drain();
      }
      const stoppedSessionId = ProviderSessionId.make("persisted-closed-session");
      yield* events.write({
        events: [
          {
            id: EventId.make("closed-session-record"),
            type: "provider-session.updated",
            threadId: target,
            occurredAt: now,
            payload: {
              id: stoppedSessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              status: "stopped",
              cwd: process.cwd(),
              model: "test",
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
        ],
      });
      if (scenario === "detached-session" || scenario === "busy-session") {
        const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* manager.open({
          threadId: target,
          providerSessionId: liveSessionId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        if (scenario === "busy-session") {
          yield* manager.open({
            threadId: neighbor,
            providerSessionId: liveSessionId,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimePolicy: {
              cwd: process.cwd(),
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });
          yield* events.write({
            events: [
              {
                id: EventId.make("neighbor-working"),
                type: "run.updated",
                threadId: neighbor,
                occurredAt: now,
                payload: {
                  id: RunId.make("neighbor-run"),
                  threadId: neighbor,
                  ordinal: 1,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
                  providerThreadId: ProviderThreadId.make("neighbor-history"),
                  userMessageId: MessageId.make("neighbor-message"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
          assert.deepEqual(
            yield* manager.otherWorkingThreads({
              providerSessionId: liveSessionId,
              threadId: target,
            }),
            [neighbor],
          );
        }
        yield* events.write({
          events: [
            {
              id: EventId.make("detach-display-binding"),
              type: "provider-session.detached",
              threadId: target,
              occurredAt: now,
              payload: {
                providerSessionId: liveSessionId,
                detachedAt: now,
                reason: "Display binding detached; native process remains alive.",
              },
            },
          ],
        });
        const bound = yield* projections.getThreadRecords(target, ["providerSessions"]);
        assert.isFalse(bound.providerSessions.some((session) => session.id === liveSessionId));
        assert.isTrue(writerOpen);
      }
      assert.deepEqual(calls, []);
      cleanupCalls.length = 0;
      failDevices = scenario === "device-cleanup-failure";
      if (independentChild) {
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:child-first"),
          threadId: childId,
        });
        if (scenario === "side-chat-independent-pending") {
          const claimed = yield* outbox.claimNext({ workerId: "child-worker" });
          assert.isTrue(Option.isSome(claimed));
          if (Option.isSome(claimed)) assert.equal(claimed.value.threadId, childId);
        }
      }
      if (scenario === "legacy-sweep") {
        const thread = yield* projections.getThread(target);
        yield* events.write({
          events: [
            {
              id: EventId.make("old-soft-deletion"),
              type: "thread.deleted",
              threadId: target,
              occurredAt: now,
              payload: {
                ...thread,
                deletedAt: now,
                historyDeletion: {
                  requestId: CommandId.make("old-delete"),
                  status: "complete",
                  message: "old completion",
                  targets: [],
                },
              },
            },
          ],
        });
        assert.include(yield* projections.getDeletionSweepThreadIds(), target);
        yield* orchestrator.recoverDelegatedTasks;
      } else {
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:first"),
          threadId: target,
        });
      }
      assert.isNull((yield* projections.getThread(target)).deletedAt);
      if (scenario === "side-chat-double-delete") {
        // A second Delete while the first is queued is a no-op for the whole group.
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:second"),
          threadId: target,
        });
      }
      if (scenario === "restart" || scenario === "worker-failed") {
        const claimed = yield* outbox.claimNext({ workerId: "lost-worker" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isSome(claimed)) {
          assert.equal(claimed.value.request.type, "thread.history-delete");
          if (scenario === "restart") {
            assert.equal((yield* outbox.reconcileAfterProcessLoss).requeued, 1);
          } else {
            yield* outbox.fail({
              effectId: claimed.value.id,
              workerId: "lost-worker",
              error: "Synthetic exhausted worker.",
            });
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("retry-dead-worker"),
              threadId: target,
            });
          }
        }
      }

      const blocked = yield* orchestrator
        .dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("change-during-delete"),
          threadId: target,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "another" },
        })
        .pipe(Effect.result);
      assert.equal(blocked._tag, "Failure");
      yield* worker.drain();
      const first = yield* projections.getThread(target);
      if (scenario === "subagent-descendants") {
        assert.isNotNull((yield* projections.getThread(childId)).deletedAt);
        assert.isNotNull((yield* projections.getThread(ThreadId.make("grandchild"))).deletedAt);
      }
      assert.equal(
        first.historyDeletion?.status,
        scenario === "partial" ||
          scenario === "shared-partial" ||
          scenario === "cleanup-failure" ||
          scenario === "device-cleanup-failure" ||
          scenario === "busy-session" ||
          scenario === "side-chat-partial" ||
          scenario === "side-chat-independent-failed" ||
          scenario === "side-chat-independent-pending"
          ? "failed"
          : "complete",
      );
      assert.equal(first.worktreePath, first.deletedAt === null ? process.cwd() : null);
      assert.isNull((yield* projections.getThread(neighbor)).deletedAt);
      assert.notInclude(calls, "unrelated");
      if (scenario === "detached-session") assert.isFalse(writerOpen);
      if (
        scenario === "side-chat" ||
        scenario === "side-chat-double-delete" ||
        (independentChild && !failClaude && scenario !== "side-chat-independent-pending")
      ) {
        assert.isNotNull((yield* projections.getThread(childId)).deletedAt);
        assert.equal(calls[0], "child-history");
        yield* orchestrator.awaitThreadDeletion(target);
        yield* orchestrator.awaitThreadDeletion(childId);
        assert.equal(calls.filter((id) => id === "child-history").length, 1);
      }

      if (scenario === "side-chat-independent-pending") {
        assert.isNull(first.deletedAt);
        assert.equal((yield* projections.getThread(childId)).historyDeletion?.status, "pending");
        assert.deepEqual(calls, []);
        assert.equal((yield* outbox.reconcileAfterProcessLoss).requeued, 1);
        yield* worker.drain();
        yield* orchestrator.awaitThreadDeletion(childId);
        assert.isNull((yield* projections.getThread(target)).deletedAt);
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:after-child-finished"),
          threadId: target,
        });
        yield* worker.drain();
        yield* orchestrator.awaitThreadDeletion(target);
        assert.sameMembers(calls, ["child-history", "codex-first", "claude", "codex-return"]);
      }

      if (scenario === "side-chat-partial" || scenario === "side-chat-independent-failed") {
        assert.isNull(first.deletedAt);
        assert.isNull((yield* projections.getThread(childId)).deletedAt);
        assert.deepEqual(calls, ["child-history"]);
        const firstWait = yield* orchestrator.awaitThreadDeletion(target).pipe(Effect.result);
        assert.equal(firstWait._tag, "Failure");
        failClaude = false;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:retry-child"),
          threadId: target,
        });
        yield* worker.drain();
        yield* orchestrator.awaitThreadDeletion(target);
        yield* orchestrator.awaitThreadDeletion(childId);
        assert.isNotNull((yield* projections.getThread(childId)).deletedAt);
        assert.isNotNull((yield* projections.getThread(target)).deletedAt);
        assert.deepEqual(calls.slice(0, 2), ["child-history", "child-history"]);
        assert.sameMembers(calls.slice(2), ["codex-first", "claude", "codex-return"]);
      }

      if (scenario === "shared") {
        assert.notInclude(calls, "codex-first");
        assert.isNotNull(first.deletedAt);
      }
      if (scenario === "unsupported") assert.notInclude(calls, "other-history");
      if (scenario === "never-started") {
        assert.isNotNull(first.deletedAt);
        assert.sameMembers(calls, ["codex-first", "claude", "codex-return"]);
      }
      if (scenario === "partial" || scenario === "shared-partial") {
        assert.equal(
          first.historyDeletion!.message.includes("Shared histories are kept."),
          scenario === "shared-partial",
        );
        assert.isNull(first.deletedAt);
        // Archiving stays available while new provider work is blocked after partial cleanup.
        const archived = yield* orchestrator
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive-after-failed-deletion"),
            threadId: target,
          })
          .pipe(Effect.result);
        assert.equal(archived._tag, "Success");
        yield* worker.drain();
        failClaude = false;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:retry"),
          threadId: target,
        });
        yield* worker.drain();
        const completed = yield* projections.getThread(target);
        assert.isNotNull(completed.deletedAt);
        assert.equal(completed.historyDeletion?.status, "complete");
        assert.sameMembers(
          calls,
          scenario === "shared-partial"
            ? ["claude", "codex-return", "claude"]
            : ["codex-first", "claude", "codex-return", "claude"],
        );
      }
      if (scenario === "cleanup-failure") {
        assert.isNull(first.deletedAt);
        assert.include(first.historyDeletion!.message, "conversation logs");
        assert.notInclude(first.historyDeletion!.message, "locked fixture");
        assert.lengthOf(
          yield* sql`SELECT * FROM orchestration_v2_projection_messages WHERE thread_id = ${target}`,
          1,
        );
        assert.deepEqual(cleanupCalls, ["devices", "checkpoints", "logs"]);
        assert.include(first.historyDeletion!.completedCleanup!, "device");
        failCleanup = false;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          threadId: target,
          commandId: CommandId.make("retry-cleanup"),
        });
        yield* worker.drain();
        assert.deepEqual(cleanupCalls, ["devices", "checkpoints", "logs", "logs"]);
        assert.sameMembers(calls, ["codex-first", "claude", "codex-return"]);
      }
      if (scenario === "device-cleanup-failure") {
        assert.isNull(first.deletedAt);
        assert.include(first.historyDeletion!.message, "device claims");
        assert.notInclude(first.historyDeletion!.message, "locked fixture");
        assert.deepEqual(cleanupCalls, ["devices"]);
        failDevices = false;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          threadId: target,
          commandId: CommandId.make("retry-device-cleanup"),
        });
        yield* worker.drain();
        yield* orchestrator.awaitThreadDeletion(target);
        const completed = yield* projections.getThread(target);
        assert.isNotNull(completed.deletedAt);
        assert.equal(completed.historyDeletion!.status, "complete");
        assert.isTrue(completed.historyDeletion!.purged);
        assert.deepEqual(cleanupCalls, ["devices", "devices", "checkpoints", "logs"]);
        assert.sameMembers(calls, ["codex-first", "claude", "codex-return"]);
      }
      if (scenario === "busy-session") {
        assert.isNull(first.deletedAt);
        assert.isTrue(writerOpen);
        assert.deepEqual(calls, []);
        assert.include(
          first.historyDeletion!.message,
          "Another conversation is still using this provider",
        );
        assert.include(first.historyDeletion!.message, "Wait for its work to finish or stop it");
        const neighborRecords = yield* projections.getThreadRecords(neighbor, ["runs"]);
        const run = neighborRecords.runs[0]!;
        yield* events.write({
          events: [
            {
              id: EventId.make("neighbor-finished"),
              type: "run.updated",
              threadId: neighbor,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          threadId: target,
          commandId: CommandId.make("retry-after-neighbor-finished"),
        });
        yield* worker.drain();
        yield* orchestrator.awaitThreadDeletion(target);
        assert.isFalse(writerOpen);
        assert.sameMembers(calls, ["codex-first", "claude", "codex-return"]);
        assert.isNull((yield* projections.getThread(neighbor)).deletedAt);
      }
      const final = yield* projections.getThread(target);
      if (final.deletedAt !== null) {
        assert.equal(final.title, "Deleted conversation");
        assert.isNull(final.worktreePath);
        assert.deepEqual(
          yield* sql`SELECT * FROM orchestration_v2_projection_provider_threads WHERE thread_id = ${target}`,
          [],
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ${target}`,
          [],
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM orchestration_command_receipts WHERE aggregate_id = ${target}`,
          [],
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM orchestration_v2_effect_outbox WHERE thread_id = ${target}`,
          [],
        );
        const remaining = yield* sql<{
          event_type: string;
        }>`SELECT event_type FROM orchestration_events WHERE stream_id = ${target}`;
        assert.sameMembers(
          remaining.map((row) => row.event_type),
          ["thread.created", "thread.deleted"],
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM mcp_app_model_context WHERE thread_id = ${target}`,
          [],
        );
        assert.deepEqual(
          yield* sql`SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'uniquedeletionphrase'`,
          [],
        );
        const replay = yield* ProjectionReplay.ProjectionReplay;
        assert.isTrue((yield* replay.verify).valid);
        assert.isTrue((yield* replay.rebuild).valid);
        assert.isTrue((yield* projections.getThread(target)).historyDeletion?.purged);
        assert.isNull((yield* projections.getThread(neighbor)).deletedAt);
        assert.deepEqual(
          yield* events.write({
            events: [
              {
                id: EventId.make("late-message"),
                type: "message.updated",
                threadId: target,
                occurredAt: now,
                payload: message,
              },
            ],
          }),
          [],
        );
        assert.deepEqual(
          yield* sql`SELECT * FROM orchestration_v2_projection_messages WHERE thread_id = ${target}`,
          [],
        );
        assert.notInclude(yield* projections.getDeletionSweepThreadIds(), target);
        assert.deepEqual(yield* sql`SELECT id FROM agent_feedback ORDER BY id`, [
          { id: `feedback:${neighbor}` },
        ]);
        assert.deepEqual(
          yield* sql`SELECT name, detail, result_json, said FROM workflow_steps ORDER BY name`,
          [
            {
              name: `step:${neighbor}`,
              detail: "uniquedeletionphrase",
              result_json: '{"text":"uniquedeletionphrase"}',
              said: "uniquedeletionphrase",
            },
            { name: `step:${target}`, detail: null, result_json: null, said: null },
          ],
        );

        // The maintenance pass purges soft-deleted threads; one this deletion finished is left alone.
        const tombstone = Effect.all({
          threads: sql`SELECT * FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL ORDER BY thread_id`,
          events: sql`SELECT e.* FROM orchestration_events e
            JOIN orchestration_v2_projection_threads t ON t.thread_id = e.stream_id
            WHERE t.deleted_at IS NOT NULL ORDER BY e.sequence`,
          rows: sql`SELECT
            (SELECT COUNT(*) FROM orchestration_v2_projection_provider_threads) AS provider_threads,
            (SELECT COUNT(*) FROM orchestration_v2_projection_messages) AS messages,
            (SELECT COUNT(*) FROM orchestration_v2_effect_outbox) AS effects,
            (SELECT COUNT(*) FROM orchestration_events) AS events`,
        });
        const beforeSweep = yield* tombstone;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const sweep = Effect.gen(function* () {
          assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
          assert.deepEqual(yield* tombstone, beforeSweep);
        });
        yield* sweep;
        yield* sweep;
        assert.equal((yield* projections.getThread(target)).title, "Deleted conversation");
        assert.isTrue((yield* replay.verify).valid);
        assert.notInclude(yield* projections.getDeletionSweepThreadIds(), target);
      }
    }).pipe(Effect.provide(layer));
  },
);
