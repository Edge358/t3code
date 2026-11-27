// @effect-diagnostics nodeBuiltinImport:off -- the stand-in CLI process is built from Node streams.
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as PortScanner from "../../preview/PortScanner.ts";
import { ClaudeAgentSdkQueryRunner, layerQueryRunner } from "./ClaudeAdapterV2.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const queryRunner = layerQueryRunner.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("starts the Claude CLI with this build's optional-traffic opt-outs", () =>
  Effect.gen(function* () {
    const events = new NodeEvents.EventEmitter();
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const child = {
      stdin,
      stdout,
      killed: false,
      exitCode: null,
      kill: vi.fn(() => true),
      on: events.on.bind(events),
      once: events.once.bind(events),
      off: events.off.bind(events),
    } satisfies ClaudeSdk.SpawnedProcess;
    const signal = yield* Effect.abortSignal;
    // The SDK builds the CLI's environment itself, so whatever it passes is what the CLI gets.
    const sdkEnvironment = {
      KEPT: "value",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "0",
      DISABLE_TELEMETRY: "0",
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    };
    const querySpy = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      options?.spawnClaudeCodeProcess?.({
        command: "claude",
        args: [],
        env: sdkEnvironment,
        signal,
      });
      return { close: vi.fn() } as unknown as ClaudeSdk.Query;
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        querySpy.mockRestore();
        stdin.destroy();
        stdout.destroy();
      }),
    );
    const launched: Array<NodeJS.ProcessEnv> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner;
    const session = yield* runner.open({
      threadId: ThreadId.make("thread-spawn-privacy"),
      providerSessionId: ProviderSessionId.make("session-spawn-privacy"),
      options: {
        sessionId: "22222222-2222-4222-8222-222222222222",
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
        spawnClaudeCodeProcess: (spawnOptions) => {
          launched.push(spawnOptions.env);
          return child;
        },
      },
    });
    events.emit("exit", 0, null);
    yield* session.close;

    assert.deepEqual(launched, [
      {
        KEPT: "value",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_ENABLE_TELEMETRY: "0",
      },
    ]);
    // The environment the SDK holds is not edited in place.
    assert.equal(sdkEnvironment.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "0");
  }).pipe(Effect.provide(queryRunner)),
);
