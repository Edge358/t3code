import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";
// The shipped cases read the real policy. Upstream's cases turn cloud services on, and nothing else.
const upstreamCoverage = vi.hoisted(() => ({ cloudServices: false }));
vi.mock("@t3tools/shared/privateBuildPolicy", async (importOriginal) => {
  const shipped = (await importOriginal<typeof import("@t3tools/shared/privateBuildPolicy")>())
    .privateBuildPolicy;
  return {
    privateBuildPolicy: {
      ...shipped,
      get cloudServices() {
        return upstreamCoverage.cloudServices || shipped.cloudServices;
      },
    },
  };
});
import { privateBuildPolicy } from "@t3tools/shared/privateBuildPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopNetworkInterfaces from "./DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

const encoder = new TextEncoder();

const emptyNetworkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces = {};
const lanNetworkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces = {
  en0: [
    {
      address: "192.168.1.20",
      family: "IPv4",
      internal: false,
    },
  ],
};

const tailnetNetworkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces = {
  tailscale0: [
    {
      address: "100.90.1.2",
      family: "IPv4",
      internal: false,
    },
  ],
};

// A public address, another VPN's CGNAT address, a Hyper-V switch and the real LAN.
const windowsAdapters = [
  ["Ethernet 2", "203.0.113.7"],
  ["ProtonVPN", "100.90.1.2"],
  ["vEthernet (Default Switch)", "172.28.160.1"],
  ["Wi-Fi", "192.168.1.20"],
] as const;

const networkInterfacesOf = (
  adapters: ReadonlyArray<readonly [name: string, address: string, mac?: string]>,
): DesktopNetworkInterfaces.NetworkInterfaces =>
  Object.fromEntries(
    adapters.map(([name, address, mac]) => [
      name,
      [{ address, family: "IPv4", internal: false, ...(mac === undefined ? {} : { mac }) }],
    ]),
  );

function layerMockSpawner(statusJson: string | (() => string) = "{}", onSpawn?: () => void) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        onSpawn?.();
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(
            encoder.encode(typeof statusJson === "string" ? statusJson : statusJson()),
          ),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );
}

function layerEnvironmentFor(baseDir: string, env: Record<string, string | undefined> = {}) {
  return DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir, ...env }),
      ),
    ),
  );
}

function layer(input: {
  readonly baseDir: string;
  readonly networkInterfaces?: DesktopNetworkInterfaces.NetworkInterfaces;
  readonly env?: Record<string, string | undefined>;
  readonly spawnerLayer?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly desktopSettingsLayer?: Layer.Layer<DesktopAppSettings.DesktopAppSettings>;
  readonly managedPolicyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>;
}) {
  const env = { T3CODE_HOME: input.baseDir, ...input.env };
  const layerEnvironment = layerEnvironmentFor(input.baseDir, env);
  const layerNetwork = Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
    read: Effect.succeed(input.networkInterfaces ?? emptyNetworkInterfaces),
  });

  return DesktopServerExposure.layer.pipe(
    Layer.provideMerge(input.desktopSettingsLayer ?? DesktopAppSettings.layer),
    Layer.provideMerge(input.managedPolicyLayer ?? DesktopManagedPolicy.layerTest()),
    Layer.provideMerge(NodeFileSystem.layer),
    Layer.provideMerge(NodeHttpClient.layerUndici),
    Layer.provideMerge(input.spawnerLayer ?? layerMockSpawner()),
    Layer.provideMerge(layerNetwork),
    Layer.provideMerge(DesktopConfig.layerTest(env)),
    Layer.provideMerge(layerEnvironment),
  );
}

const withHarness = <A, E, R>(
  networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces,
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
    | DesktopServerExposure.DesktopServerExposure
    | DesktopAppSettings.DesktopAppSettings
  >,
  env: Record<string, string | undefined> = {},
  spawnerLayer?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>,
  desktopSettingsLayer?: Layer.Layer<DesktopAppSettings.DesktopAppSettings>,
  managedPolicyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-server-exposure-test-",
    });
    return yield* effect.pipe(
      Effect.provide(
        layer({
          baseDir,
          networkInterfaces,
          env,
          ...(spawnerLayer ? { spawnerLayer } : {}),
          ...(desktopSettingsLayer ? { desktopSettingsLayer } : {}),
          ...(managedPolicyLayer ? { managedPolicyLayer } : {}),
        }),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

const turnOnNetworkAccess = (
  platform: NodeJS.Platform,
  adapters: ReadonlyArray<readonly [name: string, address: string, mac?: string]>,
) =>
  withHarness(
    networkInterfacesOf(adapters),
    Effect.gen(function* () {
      const service = yield* DesktopServerExposure.DesktopServerExposure;
      yield* service.configureFromSettings({ port: 4173 });
      return (yield* service.setMode("network-accessible")).state.advertisedHost;
    }),
  ).pipe(Effect.provideService(HostProcess.Platform, platform));

describe("DesktopServerExposure in the shipped build", () => {
  it.effect("stays on loopback until network access is turned on", () =>
    withHarness(
      { ...tailnetNetworkInterfaces, ...lanNetworkInterfaces },
      Effect.gen(function* () {
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assert.isFalse(privateBuildPolicy.cloudServices);
        assert.equal(DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.serverExposureMode, "local-only");
        assert.equal((yield* settings.load).serverExposureMode, "local-only");

        const state = yield* service.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "local-only");
        assert.equal(state.endpointUrl, null);
        assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");
        assert.deepEqual(
          (yield* service.getAdvertisedEndpoints).map((endpoint) => endpoint.httpBaseUrl),
          ["http://127.0.0.1:4173/"],
        );
      }),
    ),
  );

  it.effect("serves the LAN, and only the LAN, once network access is turned on", () => {
    let statusReads = 0;
    return withHarness(
      { ...tailnetNetworkInterfaces, ...lanNetworkInterfaces },
      Effect.gen(function* () {
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* service.configureFromSettings({ port: 4173 });

        const change = yield* service.setMode("network-accessible");
        assert.isTrue(change.requiresRelaunch);
        assert.equal(change.state.mode, "network-accessible");
        assert.equal(change.state.endpointUrl, "http://192.168.1.20:4173");
        assert.equal((yield* service.backendConfig).bindHost, "0.0.0.0");
        assert.equal((yield* settings.get).serverExposureMode, "network-accessible");

        const serve = yield* service.setTailscaleServeEnabled({ enabled: true });
        assert.isFalse(serve.state.tailscaleServeEnabled);
        assert.isFalse((yield* service.backendConfig).tailscaleServeEnabled);
        assert.isFalse((yield* settings.get).tailscaleServeEnabled);

        assert.deepEqual(
          (yield* service.getAdvertisedEndpoints).map((endpoint) => [
            endpoint.reachability,
            endpoint.httpBaseUrl,
          ]),
          [
            ["loopback", "http://127.0.0.1:4173/"],
            ["lan", "http://192.168.1.20:4173/"],
          ],
        );
        assert.equal(statusReads, 0);

        yield* service.setMode("local-only");
        assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");
      }),
      {},
      layerMockSpawner(
        `{"Self":{"DNSName":"desktop.tail.ts.net.","TailscaleIPs":["100.90.1.2"]}}`,
        () => {
          statusReads += 1;
        },
      ),
    );
  });

  it.effect("keeps network access and Tailscale Serve saved by stock T3 Code off", () =>
    withHarness(
      lanNetworkInterfaces,
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `{"serverExposureMode":"network-accessible","tailscaleServeEnabled":true}\n`,
        );

        const saved = yield* settings.load;
        assert.equal(saved.serverExposureMode, "local-only");
        assert.isFalse(saved.tailscaleServeEnabled);

        const state = yield* service.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "local-only");
        assert.equal(state.endpointUrl, null);
        assert.isFalse(state.tailscaleServeEnabled);
        const backendConfig = yield* service.backendConfig;
        assert.equal(backendConfig.bindHost, "127.0.0.1");
        assert.isFalse(backendConfig.tailscaleServeEnabled);
      }),
    ),
  );

  it.effect("remembers network access turned on in this build until it is turned off", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-server-exposure-test-",
      });
      // Each launch builds the services again over the same home, as a restart does.
      const launch = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layer({ baseDir, networkInterfaces: lanNetworkInterfaces })));
      const start = Effect.gen(function* () {
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.load;
        const state = yield* service.configureFromSettings({ port: 4173 });
        return { service, settings, state, bindHost: (yield* service.backendConfig).bindHost };
      });
      const savedFile = Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return yield* fileSystem.readFileString(environment.desktopSettingsPath);
      });
      const marker = `"networkAccessChosenInPrivateBuild":true`;

      yield* launch(
        Effect.gen(function* () {
          const { service, settings, bindHost } = yield* start;
          assert.equal(bindHost, "127.0.0.1");

          yield* service.setMode("network-accessible");
          assert.include(yield* savedFile, marker);
          yield* settings.setMainWindowBounds({ x: 10, y: 20, width: 900, height: 600 }, false);
          assert.include(yield* savedFile, marker);
        }),
      );

      yield* launch(
        Effect.gen(function* () {
          const { service, state, bindHost } = yield* start;
          assert.equal(state.mode, "network-accessible");
          assert.equal(state.endpointUrl, "http://192.168.1.20:4173");
          assert.equal(bindHost, "0.0.0.0");

          yield* service.setMode("local-only");
          const saved = yield* savedFile;
          assert.notInclude(saved, "networkAccessChosenInPrivateBuild");
          assert.notInclude(saved, "network-accessible");
        }),
      );

      yield* launch(
        Effect.gen(function* () {
          const { state, bindHost } = yield* start;
          assert.equal(state.mode, "local-only");
          assert.equal(bindHost, "127.0.0.1");
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
  );

  it.effect("ignores endpoints and hosts off the home LAN named by the environment", () =>
    Effect.gen(function* () {
      const hosts = [
        "100.90.1.2",
        "203.0.113.7",
        "desktop.example.test",
        "127.0.0.1",
        "169.254.10.1",
        "0.0.0.0",
        "198.18.0.1",
        "010.0.0.1",
      ];
      yield* Effect.forEach(
        hosts,
        (host) =>
          withHarness(
            lanNetworkInterfaces,
            Effect.gen(function* () {
              const service = yield* DesktopServerExposure.DesktopServerExposure;
              yield* service.configureFromSettings({ port: 4173 });
              assert.deepEqual(
                (yield* service.getAdvertisedEndpoints).map((endpoint) => endpoint.httpBaseUrl),
                ["http://127.0.0.1:4173/"],
                host,
              );

              const change = yield* service.setMode("network-accessible");
              assert.equal(change.state.advertisedHost, "192.168.1.20", host);
              assert.deepEqual(
                (yield* service.getAdvertisedEndpoints).map((endpoint) => endpoint.httpBaseUrl),
                ["http://127.0.0.1:4173/", "http://192.168.1.20:4173/"],
                host,
              );
            }),
            {
              T3CODE_DESKTOP_LAN_HOST: host,
              T3CODE_DESKTOP_HTTPS_ENDPOINTS: "https://public.example.test",
            },
          ),
        { discard: true },
      );

      yield* withHarness(
        tailnetNetworkInterfaces,
        Effect.gen(function* () {
          const service = yield* DesktopServerExposure.DesktopServerExposure;
          yield* service.configureFromSettings({ port: 4173 });
          assert.instanceOf(
            yield* Effect.flip(service.setMode("network-accessible")),
            DesktopServerExposure.DesktopServerExposureNoNetworkAddressError,
          );
          assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");
        }),
        { T3CODE_DESKTOP_LAN_HOST: "100.90.1.2" },
      );
    }),
  );

  it.effect("advertises a home-LAN host named by the environment", () =>
    Effect.forEach(
      ["192.168.1.50", "10.0.0.5", "172.16.4.2"],
      (host) =>
        withHarness(
          lanNetworkInterfaces,
          Effect.gen(function* () {
            const service = yield* DesktopServerExposure.DesktopServerExposure;
            yield* service.configureFromSettings({ port: 4173 });

            const change = yield* service.setMode("network-accessible");
            assert.equal(change.state.endpointUrl, `http://${host}:4173`);
            assert.deepEqual(
              (yield* service.getAdvertisedEndpoints).map((endpoint) => endpoint.httpBaseUrl),
              ["http://127.0.0.1:4173/", `http://${host}:4173/`],
            );
          }),
          { T3CODE_DESKTOP_LAN_HOST: host },
        ),
      { discard: true },
    ),
  );

  it.effect("advertises the home-LAN address whatever order the adapters come in", () => {
    const orders = [windowsAdapters, windowsAdapters.toReversed()].flatMap((adapters) =>
      adapters.map((_, start) => [...adapters.slice(start), ...adapters.slice(0, start)]),
    );
    return Effect.forEach(
      orders,
      (order) =>
        withHarness(
          networkInterfacesOf(order),
          Effect.gen(function* () {
            const service = yield* DesktopServerExposure.DesktopServerExposure;
            yield* service.configureFromSettings({ port: 4173 });

            const change = yield* service.setMode("network-accessible");
            assert.equal(change.state.advertisedHost, "192.168.1.20");
            assert.deepEqual(
              (yield* service.getAdvertisedEndpoints).map((endpoint) => endpoint.httpBaseUrl),
              ["http://127.0.0.1:4173/", "http://192.168.1.20:4173/"],
            );
          }),
        ),
      { discard: true },
    );
  });

  it.effect("does not open the network when no adapter has a home-LAN address", () =>
    withHarness(
      networkInterfacesOf(windowsAdapters.filter(([name]) => name !== "Wi-Fi")),
      Effect.gen(function* () {
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        yield* service.configureFromSettings({ port: 4173 });

        const refused = yield* Effect.flip(service.setMode("network-accessible"));
        assert.instanceOf(
          refused,
          DesktopServerExposure.DesktopServerExposureNoNetworkAddressError,
        );
        assert.equal(
          refused.message,
          "Network access needs a wired or Wi-Fi connection with a private address (such as 192.168.x.x). Tailscale addresses do not count.",
        );
        assert.equal((yield* service.getState).endpointUrl, null);
        assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");
      }),
    ),
  );

  it.effect("does not take a VPN, tunnel or host-only adapter for the home LAN", () =>
    withHarness(
      networkInterfacesOf([
        ["wg0", "10.8.0.2"],
        ["utun4", "10.9.0.2"],
        ["tun0", "192.168.200.1"],
        ["docker0", "172.17.0.1"],
        ["VirtualBox Host-Only Ethernet Adapter", "192.168.56.1"],
      ]),
      Effect.gen(function* () {
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        yield* service.configureFromSettings({ port: 4173 });

        assert.instanceOf(
          yield* Effect.flip(service.setMode("network-accessible")),
          DesktopServerExposure.DesktopServerExposureNoNetworkAddressError,
        );
        assert.equal((yield* service.getState).endpointUrl, null);
        assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");
      }),
    ),
  );

  it.effect("advertises Wi-Fi when a Windows VPN adapter is enumerated first", () =>
    Effect.gen(function* () {
      const host = yield* turnOnNetworkAccess("win32", [
        ["ProtonVPN", "10.2.0.2"],
        ["Wi-Fi", "192.168.1.20"],
      ]);
      assert.equal(host, "192.168.1.20");
    }),
  );

  it.effect("skips a VirtualBox or VMware host-only adapter Windows named Ethernet", () =>
    Effect.gen(function* () {
      const host = yield* turnOnNetworkAccess("win32", [
        ["Ethernet 2", "192.168.56.1", "0a:00:27:00:00:13"],
        ["Ethernet 3", "192.168.132.1", "00:50:56:c0:00:08"],
        ["Wi-Fi", "192.168.1.20", "a4:b1:c1:22:33:44"],
      ]);
      assert.equal(host, "192.168.1.20");
    }),
  );

  it.effect("advertises Ethernet ahead of a Windows adapter with an unrecognised name", () =>
    Effect.gen(function* () {
      const host = yield* turnOnNetworkAccess("win32", [
        ["Local Area Connection 2", "10.8.0.6"],
        ["Ethernet", "192.168.1.10"],
      ]);
      assert.equal(host, "192.168.1.10");
    }),
  );

  it.effect("keeps the adapter order off Windows", () =>
    Effect.gen(function* () {
      const host = yield* turnOnNetworkAccess("darwin", [
        ["Local Area Connection 2", "10.8.0.6"],
        ["Ethernet", "192.168.1.10"],
      ]);
      assert.equal(host, "10.8.0.6");
    }),
  );

  it.effect("uses a Windows adapter with an unrecognised name when it is the only one", () =>
    Effect.gen(function* () {
      const host = yield* turnOnNetworkAccess("win32", [["Local Area Connection", "10.0.0.5"]]);
      assert.equal(host, "10.0.0.5");
    }),
  );

  it.effect("does not take a Windows VPN adapter for the home LAN", () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        turnOnNetworkAccess("win32", [["WireGuard Tunnel", "10.9.0.2"]]),
      );
      assert.instanceOf(refused, DesktopServerExposure.DesktopServerExposureNoNetworkAddressError);
      assert.equal(
        refused.message,
        "Network access needs a wired or Wi-Fi connection with a private address (such as 192.168.x.x). Tailscale addresses do not count.",
      );
    }),
  );

  it.effect("does not open the network for a host that only Tailscale reaches", () =>
    withHarness(
      tailnetNetworkInterfaces,
      Effect.gen(function* () {
        const service = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* service.configureFromSettings({ port: 4173 });

        const refused = yield* Effect.flip(service.setMode("network-accessible"));
        assert.instanceOf(
          refused,
          DesktopServerExposure.DesktopServerExposureNoNetworkAddressError,
        );
        assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");

        yield* settings.setServerExposureMode("network-accessible");
        const state = yield* service.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "local-only");
        assert.equal((yield* service.backendConfig).bindHost, "127.0.0.1");
      }),
    ),
  );
});

describe("DesktopServerExposure", () => {
  beforeEach(() => {
    upstreamCoverage.cloudServices = true;
  });
  afterEach(() => {
    upstreamCoverage.cloudServices = false;
  });

  it.effect("uses cached Tailscale identity to exclude another VPN's pairing address", () => {
    let statusReads = 0;
    return withHarness(
      {
        ...lanNetworkInterfaces,
        pvpnksintrf1: [{ address: "100.85.0.1", family: "IPv4", internal: false }],
        vpn0: [{ address: "100.74.126.34", family: "IPv4", internal: false }],
      },
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        yield* serverExposure.setMode("network-accessible");

        const endpoints = yield* serverExposure.getAdvertisedEndpoints;
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          ["http://127.0.0.1:4173/", "http://192.168.1.20:4173/", "http://100.74.126.34:4173/"],
        );
        assert.deepEqual(yield* serverExposure.getAdvertisedEndpoints, endpoints);
        assert.equal(statusReads, 1);
      }),
      {},
      layerMockSpawner(`{"Self":{"TailscaleIPs":["100.74.126.34"]}}`, () => {
        statusReads += 1;
      }),
    );
  });

  it.effect("falls back to local-only without losing the requested network preference", () =>
    withHarness(
      emptyNetworkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* settings.setServerExposureMode("network-accessible");

        const state = yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "local-only");
        assert.equal(state.endpointUrl, null);
        assert.equal((yield* settings.get).serverExposureMode, "network-accessible");

        const backendConfig = yield* serverExposure.backendConfig;
        assert.equal(backendConfig.bindHost, "127.0.0.1");
        assert.equal(backendConfig.httpBaseUrl.href, "http://127.0.0.1:4173/");
      }),
    ),
  );

  it.effect("starts local-only, Serve off, when a managed policy keeps clients local", () =>
    withHarness(
      lanNetworkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setServerExposureMode("network-accessible");
        yield* settings.setTailscaleServe({ enabled: true, port: Option.none() });

        const state = yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "local-only");
        const backendConfig = yield* serverExposure.backendConfig;
        assert.equal(backendConfig.bindHost, "127.0.0.1");
        assert.isFalse(backendConfig.tailscaleServeEnabled);
        // Choosing them again while the policy applies does not widen the backend either.
        yield* serverExposure.setMode("network-accessible");
        yield* serverExposure.setTailscaleServeEnabled({ enabled: true });
        assert.equal((yield* serverExposure.backendConfig).bindHost, "127.0.0.1");
        assert.isFalse((yield* serverExposure.backendConfig).tailscaleServeEnabled);
        // The saved choice returns once the policy allows it.
        const saved = yield* settings.get;
        assert.equal(saved.serverExposureMode, "network-accessible");
        assert.isTrue(saved.tailscaleServeEnabled);
      }),
      {},
      undefined,
      undefined,
      DesktopManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { clients: ["desktop"] },
      }),
    ),
  );

  it.effect("persists network-accessible mode and updates backend binding state", () =>
    withHarness(
      lanNetworkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* settings.load;
        yield* serverExposure.configureFromSettings({ port: 4173 });

        const change = yield* serverExposure.setMode("network-accessible");
        assert.equal(change.requiresRelaunch, true);
        assert.deepEqual(change.state, {
          mode: "network-accessible",
          endpointUrl: "http://192.168.1.20:4173",
          advertisedHost: "192.168.1.20",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        });

        const backendConfig = yield* serverExposure.backendConfig;
        assert.equal(backendConfig.bindHost, "0.0.0.0");
        assert.equal(backendConfig.httpBaseUrl.href, "http://127.0.0.1:4173/");

        const persisted = yield* settings.get;
        assert.equal(persisted.serverExposureMode, "network-accessible");
      }),
    ),
  );

  it.effect("advertises the Wi-Fi or Ethernet address ahead of bridges and tunnels", () =>
    withHarness(
      {
        bridge0: [{ address: "192.168.2.1", family: "IPv4", internal: false }],
        utun4: [{ address: "10.8.0.2", family: "IPv4", internal: false }],
        en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      },
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });

        const change = yield* serverExposure.setMode("network-accessible");
        assert.equal(change.state.advertisedHost, "192.168.1.20");
      }),
    ),
  );

  it.effect("advertises the current LAN address after the network changes", () => {
    const networkInterfaces: Record<
      string,
      readonly DesktopNetworkInterfaces.DesktopNetworkInterfaceInfo[] | undefined
    > = { ...lanNetworkInterfaces };

    return withHarness(
      networkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        yield* serverExposure.setMode("network-accessible");

        networkInterfaces.en0 = [{ address: "10.0.0.5", family: "IPv4", internal: false }];

        const state = yield* serverExposure.getState;
        assert.equal(state.advertisedHost, "10.0.0.5");
        assert.equal(state.endpointUrl, "http://10.0.0.5:4173");
        const endpoints = yield* serverExposure.getAdvertisedEndpoints;
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          ["http://127.0.0.1:4173/", "http://10.0.0.5:4173/"],
        );
        assert.equal((yield* serverExposure.backendConfig).bindHost, "0.0.0.0");
      }),
    );
  });

  it.effect("persists tailscale serve preferences atomically and reports no-op updates", () =>
    withHarness(
      emptyNetworkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;

        yield* settings.load;
        yield* serverExposure.configureFromSettings({ port: 4173 });

        const changed = yield* serverExposure.setTailscaleServeEnabled({
          enabled: true,
          port: 8443,
        });
        assert.equal(changed.requiresRelaunch, true);
        assert.equal(changed.state.tailscaleServeEnabled, true);
        assert.equal(changed.state.tailscaleServePort, 8443);

        const unchanged = yield* serverExposure.setTailscaleServeEnabled({
          enabled: true,
          port: 8443,
        });
        assert.equal(unchanged.requiresRelaunch, false);

        const persisted = yield* settings.get;
        assert.equal(persisted.tailscaleServeEnabled, true);
        assert.equal(persisted.tailscaleServePort, 8443);
      }),
    ),
  );

  it.effect("keeps a Tailscale Serve change made while a mode change is saving", () =>
    Effect.gen(function* () {
      const modeWriteStarted = yield* Deferred.make<void>();
      const releaseModeWrite = yield* Deferred.make<void>();
      const settingsLayer = Layer.effect(
        DesktopAppSettings.DesktopAppSettings,
        Effect.gen(function* () {
          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          return DesktopAppSettings.DesktopAppSettings.of({
            ...settings,
            setServerExposureMode: (mode) =>
              Deferred.succeed(modeWriteStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseModeWrite)),
                Effect.andThen(settings.setServerExposureMode(mode)),
              ),
          });
        }),
      ).pipe(Layer.provide(DesktopAppSettings.layerTest()));

      return yield* withHarness(
        lanNetworkInterfaces,
        Effect.gen(function* () {
          const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
          yield* serverExposure.configureFromSettings({ port: 4173 });

          const modeChange = yield* serverExposure
            .setMode("network-accessible")
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(modeWriteStarted);
          const tailscaleChange = yield* serverExposure
            .setTailscaleServeEnabled({ enabled: true, port: 8443 })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(releaseModeWrite, undefined);
          yield* Fiber.join(modeChange);
          yield* Fiber.join(tailscaleChange);

          const state = yield* serverExposure.getState;
          assert.equal(state.mode, "network-accessible");
          assert.equal(state.tailscaleServeEnabled, true);
          assert.equal(state.tailscaleServePort, 8443);
        }),
        {},
        undefined,
        settingsLayer,
      );
    }),
  );

  it.effect("keeps LAN and Tailscale endpoints distinct when Tailscale is enumerated first", () =>
    withHarness(
      { ...tailnetNetworkInterfaces, ...lanNetworkInterfaces },
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        yield* serverExposure.setMode("network-accessible");

        const endpoints = yield* serverExposure.getAdvertisedEndpoints;
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          ["http://127.0.0.1:4173/", "http://192.168.1.20:4173/", "http://100.90.1.2:4173/"],
        );
      }),
    ),
  );

  it.effect("keeps Tailscale-only hosts network-accessible", () =>
    withHarness(
      tailnetNetworkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setServerExposureMode("network-accessible");

        const state = yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "network-accessible");
        assert.equal(state.advertisedHost, null);
        assert.equal(state.endpointUrl, null);
        assert.equal((yield* serverExposure.backendConfig).bindHost, "0.0.0.0");

        const endpoints = yield* serverExposure.getAdvertisedEndpoints;
        assert.deepEqual(
          endpoints.map((endpoint) => [endpoint.reachability, endpoint.httpBaseUrl]),
          [
            ["loopback", "http://127.0.0.1:4173/"],
            ["private-network", "http://100.90.1.2:4173/"],
          ],
        );
      }),
    ),
  );

  it.effect(
    "refreshes Tailscale status when addresses change and caches unchanged addresses",
    () => {
      const networkInterfaces: Record<
        string,
        readonly DesktopNetworkInterfaces.DesktopNetworkInterfaceInfo[] | undefined
      > = { ...lanNetworkInterfaces };
      let statusJson = "{}";
      let statusReads = 0;

      return withHarness(
        networkInterfaces,
        Effect.gen(function* () {
          const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
          yield* serverExposure.configureFromSettings({ port: 4173 });
          yield* serverExposure.setMode("network-accessible");

          const initial = yield* serverExposure.getAdvertisedEndpoints;
          assert.deepEqual(
            initial.map((endpoint) => endpoint.httpBaseUrl),
            ["http://127.0.0.1:4173/", "http://192.168.1.20:4173/"],
          );
          assert.equal(statusReads, 1);

          for (const [address, dnsName] of [
            ["100.90.1.2", "desktop.tail.ts.net"],
            ["100.90.1.3", "desktop.other-tail.ts.net"],
          ] as const) {
            networkInterfaces.vpn0 = [{ address, family: "IPv4", internal: false }];
            statusJson = JSON.stringify({
              Self: { DNSName: `${dnsName}.`, TailscaleIPs: [address] },
            });
            const previousReads = statusReads;

            const endpoints = yield* serverExposure.getAdvertisedEndpoints;
            assert.deepEqual(
              endpoints.map((endpoint) => endpoint.httpBaseUrl),
              [
                "http://127.0.0.1:4173/",
                "http://192.168.1.20:4173/",
                `http://${address}:4173/`,
                `https://${dnsName}/`,
              ],
            );
            assert.equal(statusReads, previousReads + 1);
            assert.deepEqual(yield* serverExposure.getAdvertisedEndpoints, endpoints);
            assert.equal(statusReads, previousReads + 1);
          }
        }),
        {},
        layerMockSpawner(
          () => statusJson,
          () => {
            statusReads += 1;
          },
        ),
      );
    },
  );

  it.effect("preserves explicit Tailscale exposure overrides", () =>
    withHarness(
      lanNetworkInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        const change = yield* serverExposure.setMode("network-accessible");

        assert.equal(change.state.advertisedHost, "100.90.1.2");
        assert.equal(change.state.endpointUrl, "http://100.90.1.2:4173");

        const endpoints = yield* serverExposure.getAdvertisedEndpoints;
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          ["http://127.0.0.1:4173/", "http://100.90.1.2:4173/", "https://public.example.test/"],
        );
      }),
      {
        T3CODE_DESKTOP_LAN_HOST: "100.90.1.2",
        T3CODE_DESKTOP_HTTPS_ENDPOINTS: "https://public.example.test",
      },
    ),
  );
});
