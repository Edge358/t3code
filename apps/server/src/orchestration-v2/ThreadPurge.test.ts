import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { purgeCompletedThreads } from "./ThreadPurge.ts";

const database = SqlitePersistence.layerMemory;
const stores = Layer.mergeAll(
  database,
  EventStore.layer.pipe(Layer.provideMerge(database)),
  ProjectionStore.layer.pipe(Layer.provideMerge(database)),
);
const layerTest = Layer.mergeAll(stores, EventSink.layer.pipe(Layer.provide(stores)));

const providerInstanceId = ProviderInstanceId.make("codex");

// A thread's current-version events through a completed Delete: created, one message, deleted.
const writeDeletedThread = Effect.fn("test.writeDeletedThread")(function* (key: string) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${key}`);
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make(`project:${key}`),
    title: "Private legacy title",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${key}:created`),
        type: "thread.created",
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${key}:message`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: MessageId.make(`message:${key}`),
          threadId,
          createdBy: "user",
          creationSource: "web",
          runId: null,
          nodeId: null,
          role: "user",
          text: "imported secret",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:${key}:deleted`),
        type: "thread.deleted",
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...thread,
          deletedAt: now,
          updatedAt: now,
          historyDeletion: {
            requestId: CommandId.make(`command:${key}`),
            status: "complete",
            message: "Local conversation deletion finished.",
            targets: [],
          },
        },
      },
    ],
  });
  return threadId;
});

const keptEvents = Effect.fn("test.keptEvents")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const kept = yield* sql<{
    readonly event_id: string;
    readonly event_type: string;
    readonly version: number;
    readonly leaked: number;
  }>`
    SELECT event_id, event_type, application_event_version AS version,
      (payload_json LIKE '%secret%' OR payload_json LIKE '%Private legacy title%') AS leaked
    FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
  `;
  return kept.map((row) => ({ ...row }));
});

it.effect(
  "a legacy-imported thread keeps two sanitized anchors and none of its first-version events",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:purge-legacy");
      // What the first protocol wrote before the thread was imported: lower sequences, version 1.
      for (const [index, type] of ["thread.created", "thread.message-sent"].entries()) {
        yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`legacy:${type}`}, 'thread', ${threadId}, ${index}, ${type},
          '2026-09-04T00:00:00.000Z', 'client',
          ${JSON.stringify({ threadId, title: "Private legacy title", text: "legacy secret" })},
          '{}', 1
        )
      `;
      }
      yield* writeDeletedThread("purge-legacy");

      yield* sql.withTransaction(purgeCompletedThreads(sql, [threadId]));

      assert.deepEqual(yield* keptEvents(threadId), [
        {
          event_id: "event:purge-legacy:created",
          event_type: "thread.created",
          version: 2,
          leaked: 0,
        },
        {
          event_id: "event:purge-legacy:deleted",
          event_type: "thread.deleted",
          version: 2,
          leaked: 0,
        },
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["created", "deleted"] as const)(
  "a stream without a current-version thread.%s keeps only its other anchor",
  (missing) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const key = `purge-no-${missing}`;
      const threadId = yield* writeDeletedThread(key);
      yield* sql`DELETE FROM orchestration_events WHERE event_id = ${`event:${key}:${missing}`}`;

      yield* sql.withTransaction(purgeCompletedThreads(sql, [threadId]));

      const other = missing === "created" ? "deleted" : "created";
      assert.deepEqual(yield* keptEvents(threadId), [
        { event_id: `event:${key}:${other}`, event_type: `thread.${other}`, version: 2, leaked: 0 },
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a stream with neither current-version anchor keeps no event", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const key = "purge-no-anchor";
    const threadId = yield* writeDeletedThread(key);
    yield* sql`
      DELETE FROM orchestration_events
      WHERE event_id IN (${`event:${key}:created`}, ${`event:${key}:deleted`})
    `;

    yield* sql.withTransaction(purgeCompletedThreads(sql, [threadId]));

    assert.deepEqual(yield* keptEvents(threadId), []);
  }).pipe(Effect.provide(layerTest)),
);
