// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import { privateBuildPolicy } from "@t3tools/shared/privateBuildPolicy";
import {
  acceptsHomeNetworkConnection,
  acceptsPrivateNetworkConnection,
  allowsTailscaleServe,
  checkedListener,
  checkHomeNetworkBindHost,
  closeNonPrivateNetworkConnections,
  connectionFilterForBindHost,
  installConnectionFilter,
  headlessServeOutput,
  loopbackUrlHostForAddress,
  plainHttpWarning,
  resolveHeadlessConnectionString,
  resolveLocalOrigin,
} from "./startupAccess.ts";

const ipv4 = (address: string, internal = false): NodeOS.NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});

it("resolves wildcard hosts to a concrete external interface when one is available", () => {
  const connectionString = resolveHeadlessConnectionString("0.0.0.0", 3773, {
    interfaces: { en0: [ipv4("192.168.1.42")], lo0: [ipv4("127.0.0.1", true)] },
    platform: "linux",
  });

  expect(connectionString).toBe("http://192.168.1.42:3773");
});

it("skips public and container addresses for a private-network listener", () => {
  const interfaces = {
    eth0: [ipv4("203.0.113.7")],
    docker0: [ipv4("172.17.0.1")],
    bridge200: [ipv4("192.168.64.1")],
    eth1: [ipv4("10.0.0.5")],
  };

  // Upstream's choice for a listener that is not private-network only, with cloud services on.
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces,
      platform: "linux",
      homeNetworkOnly: false,
    }),
  ).toBe("http://203.0.113.7:3773");
  // As shipped, the listener closes the public address and no other device reaches docker0's.
  expect(resolveHeadlessConnectionString("0.0.0.0", 3773, { interfaces, platform: "linux" })).toBe(
    "http://10.0.0.5:3773",
  );
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces,
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://10.0.0.5:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { eth0: [ipv4("203.0.113.7")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://127.0.0.1:3773");
});

it("names the bound loopback address instead of localhost", () => {
  const options = { interfaces: {}, platform: "linux" as const };
  expect(resolveHeadlessConnectionString(undefined, 3773, options)).toBe("http://127.0.0.1:3773");
  expect(resolveHeadlessConnectionString("::", 3773, options)).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin(undefined, 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("0.0.0.0", 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("[::]", 3773)).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin("192.168.1.42", 3773)).toBe("http://192.168.1.42:3773");
});

it("prefers a LAN address over a tailnet one for a private-network pairing URL", () => {
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { tailscale0: [ipv4("100.101.102.103")], en0: [ipv4("192.168.1.42")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://192.168.1.42:3773");
});

it("offers only a home-LAN address for the home network, even when none is a candidate", () => {
  const interfaces = {
    // A proxy adapter's fake-ip range, link-local, and the reserved 0/8.
    Meta: [ipv4("198.18.0.1")],
    en5: [ipv4("169.254.10.1")],
    odd0: [ipv4("0.1.2.3")],
    tailscale0: [
      ipv4("100.101.102.103"),
      {
        address: "fd7a:115c:a1e0::1",
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6" as const,
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: "fd7a:115c:a1e0::1/64",
        scopeid: 0,
      },
    ],
    utun7: [ipv4("100.85.0.1")],
  };
  const resolve = (options: { privateNetworkOnly?: boolean; homeNetworkOnly?: boolean }) =>
    resolveHeadlessConnectionString("0.0.0.0", 3773, { interfaces, platform: "linux", ...options });

  // The shipped policy: the listener would close these, so the pairing URL stays on this machine.
  expect(resolve({ privateNetworkOnly: true })).toBe("http://127.0.0.1:3773");
  expect(resolve({})).toBe("http://127.0.0.1:3773");
  // Upstream's fallback, as it is with cloud services on.
  expect(resolve({ privateNetworkOnly: true, homeNetworkOnly: false })).toBe(
    "http://198.18.0.1:3773",
  );
  expect(resolve({ homeNetworkOnly: false })).toBe("http://198.18.0.1:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { ...interfaces, en0: [ipv4("192.168.1.42")] },
      platform: "linux",
    }),
  ).toBe("http://192.168.1.42:3773");
});

it("skips Windows VirtualBox and VMware host-only adapters for a private-network listener", () => {
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: {
        "VirtualBox Host-Only Network": [{ ...ipv4("192.168.56.1"), mac: "0a:00:27:00:00:0a" }],
        "VMware Network Adapter VMnet8": [{ ...ipv4("192.168.159.1"), mac: "00:50:56:c0:00:08" }],
        "Wi-Fi": [{ ...ipv4("192.168.1.20"), mac: "3c:22:fb:12:34:56" }],
      },
      privateNetworkOnly: true,
      platform: "win32",
    }),
  ).toBe("http://192.168.1.20:3773");
});

it("skips Hyper-V, WSL and host-only adapters for the shipped home-network listener", () => {
  const interfaces = {
    "vEthernet (WSL (Hyper-V firewall))": [{ ...ipv4("172.29.96.1"), mac: "00:15:5d:8a:3b:01" }],
    "vEthernet (Default Switch)": [{ ...ipv4("172.20.80.1"), mac: "00:15:5d:01:02:03" }],
    "VirtualBox Host-Only Network": [{ ...ipv4("192.168.56.1"), mac: "0a:00:27:00:00:0a" }],
    "VMware Network Adapter VMnet8": [{ ...ipv4("192.168.159.1"), mac: "00:50:56:c0:00:08" }],
    "Wi-Fi": [{ ...ipv4("192.168.1.20"), mac: "3c:22:fb:12:34:56" }],
  };
  const resolve = (
    adapters: Partial<typeof interfaces>,
    options: { privateNetworkOnly?: boolean; homeNetworkOnly?: boolean } = {},
  ) =>
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: adapters,
      platform: "win32",
      ...options,
    });

  // `t3 serve --host 0.0.0.0`, and `t3 pair` against a desktop with Network access on.
  expect(resolve(interfaces)).toBe("http://192.168.1.20:3773");
  expect(resolve(interfaces, { privateNetworkOnly: true })).toBe("http://192.168.1.20:3773");
  // Each alone leaves nothing another device reaches.
  for (const name of Object.keys(interfaces).filter((name) => name !== "Wi-Fi")) {
    const only = { [name]: interfaces[name as keyof typeof interfaces] };
    expect(resolve(only)).toBe("http://127.0.0.1:3773");
  }
  // Upstream's choice with cloud services on and no private-network setting.
  expect(resolve(interfaces, { homeNetworkOnly: false })).toBe("http://172.29.96.1:3773");
});

it("skips NixOS container and systemd-nspawn veths for a private-network pairing URL", () => {
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { "ve-jellyfin": [ipv4("192.168.53.193")], eth0: [ipv4("192.168.0.18")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://192.168.0.18:3773");
});

it("targets the bound interface when the listener binds a specific address", () => {
  const hostFor = (ip: string) =>
    loopbackUrlHostForAddress(NetAddress.inetAddressFromIpStringUnsafe(ip, 3773));

  expect(hostFor("0.0.0.0")).toBe("127.0.0.1");
  expect(hostFor("::")).toBe("127.0.0.1");
  expect(hostFor("::1")).toBe("[::1]");
  expect(hostFor("127.0.0.1")).toBe("127.0.0.1");
  expect(hostFor("127.0.0.2")).toBe("127.0.0.2");
  expect(hostFor("100.101.102.103")).toBe("100.101.102.103");
});

describe("acceptsPrivateNetworkConnection", () => {
  const accepts = (localAddress: string | undefined, remoteAddress: string | undefined) =>
    acceptsPrivateNetworkConnection({ localAddress, remoteAddress });

  it("serves loopback, LAN, and tailnet clients", () => {
    expect(accepts("127.0.0.1", "127.0.0.1")).toBe(true);
    expect(accepts("::ffff:192.168.1.20", "::ffff:192.168.1.31")).toBe(true);
    expect(accepts("100.101.102.103", "100.90.1.2")).toBe(true);
  });

  it("closes connections from or to a public address", () => {
    // A cloud VM's public address is NATed to a private interface address.
    expect(accepts("172.31.4.10", "203.0.113.7")).toBe(false);
    expect(accepts("203.0.113.7", "192.168.1.31")).toBe(false);
    expect(accepts("169.254.10.1", "169.254.10.2")).toBe(false);
    expect(accepts(undefined, "192.168.1.31")).toBe(false);
  });
});

describe("acceptsHomeNetworkConnection", () => {
  const accepts = (localAddress: string | undefined, remoteAddress: string | undefined) =>
    acceptsHomeNetworkConnection({ localAddress, remoteAddress });

  it("serves loopback and LAN clients only", () => {
    expect(accepts("127.0.0.1", "127.0.0.1")).toBe(true);
    expect(accepts("::ffff:192.168.1.20", "::ffff:192.168.1.31")).toBe(true);
    expect(accepts("100.101.102.103", "100.90.1.2")).toBe(false);
    expect(accepts("192.168.1.20", "::ffff:100.90.1.2")).toBe(false);
    expect(accepts("192.168.1.20", "203.0.113.7")).toBe(false);
    expect(accepts(undefined, "192.168.1.31")).toBe(false);
  });

  it("serves every private LAN range, in plain or IPv4-mapped form", () => {
    expect(accepts("10.0.0.5", "10.0.0.9")).toBe(true);
    expect(accepts("172.16.0.5", "172.31.255.9")).toBe(true);
    expect(accepts("::FFFF:192.168.1.20", "192.168.1.31")).toBe(true);
    expect(accepts("::ffff:127.0.0.1", "::ffff:127.0.0.1")).toBe(true);
    expect(accepts("127.0.0.1", "127.9.9.9")).toBe(true);
  });

  it("closes the reserved ranges upstream counts as private", () => {
    // 198.18/15 is the fake-ip range of proxy adapters such as Clash and sing-box.
    expect(accepts("198.18.0.1", "198.19.255.254")).toBe(false);
    expect(accepts("192.168.1.20", "198.18.0.1")).toBe(false);
    expect(accepts("198.18.0.1", "192.168.1.31")).toBe(false);
    expect(accepts("0.1.2.4", "0.1.2.3")).toBe(false);
    expect(accepts("192.168.1.20", "0.0.0.0")).toBe(false);
    expect(accepts("192.168.1.20", "::ffff:198.18.0.1")).toBe(false);
    // Upstream's rule, which the cloud-on path keeps, still serves them.
    expect(
      acceptsPrivateNetworkConnection({ localAddress: "198.18.0.1", remoteAddress: "0.1.2.3" }),
    ).toBe(true);
  });

  it("closes an address that is not a strict dotted quad", () => {
    expect(accepts("192.168.1.20", "010.0.0.1")).toBe(false);
    expect(accepts("0127.0.0.1", "127.0.0.1")).toBe(false);
    expect(accepts("192.168.1.20", "192.168.1")).toBe(false);
    expect(accepts("192.168.1.20", "::ffff:010.0.0.1")).toBe(false);
  });

  it("closes link-local, CGNAT, and public peers in every form", () => {
    expect(accepts("169.254.10.1", "169.254.10.2")).toBe(false);
    expect(accepts("192.168.1.20", "::ffff:169.254.10.2")).toBe(false);
    expect(accepts("172.16.0.5", "172.32.0.9")).toBe(false);
    expect(accepts("100.64.0.1", "192.168.1.31")).toBe(false);
    expect(accepts("192.168.1.20", "100.127.255.254")).toBe(false);
    expect(accepts("::ffff:100.64.0.1", "::ffff:192.168.1.31")).toBe(false);
    // Node reports a mapped peer dotted; the hex spelling of one is not trusted.
    expect(accepts("192.168.1.20", "::ffff:c0a8:011f")).toBe(false);
    expect(accepts("192.168.1.20", "::ffff:8.8.8.8")).toBe(false);
  });

  it("serves IPv6 only between this machine's own loopback ends", () => {
    expect(accepts("::1", "::1")).toBe(true);
    expect(accepts("::1", "fe80::1")).toBe(false);
    expect(accepts("fe80::2", "fe80::1")).toBe(false);
    expect(accepts("fd00::2", "fd00::1")).toBe(false);
    expect(accepts("fd7a:115c:a1e0::2", "fd7a:115c:a1e0::1")).toBe(false);
    expect(accepts("2001:db8::2", "2001:db8::1")).toBe(false);
    expect(accepts("::", "::1")).toBe(false);
    expect(accepts("::1", "192.168.1.31")).toBe(false);
    expect(accepts("::1", undefined)).toBe(false);
  });
});

describe("connectionFilterForBindHost", () => {
  const filterFor = (
    host: string | undefined,
    privateNetworkOnly: boolean,
    cloudServices = false,
  ) => connectionFilterForBindHost(host, { privateNetworkOnly, cloudServices });

  it.each([
    "0.0.0.0",
    "::",
    "[::]",
    undefined,
    "",
    "192.168.1.20",
    "100.101.102.103",
    "fd7a:115c:a1e0::1",
    "devbox.local",
    // Not an address: the system resolver decides where a name like this binds.
    "127.example.com",
  ])("keeps a bind to %s on the home network while cloud services are off", (host) => {
    expect(filterFor(host, false)).toBe("home-network");
    expect(filterFor(host, true)).toBe("home-network");
  });

  it.each(["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost"])(
    "leaves a loopback bind to %s without the home rule",
    (host) => {
      expect(filterFor(host, false)).toBe("none");
      expect(filterFor(host, true)).toBe("private-network");
    },
  );

  it("follows only the private-network setting when cloud services are on", () => {
    for (const host of ["0.0.0.0", "::", undefined, "192.168.1.20", "127.0.0.1"]) {
      expect(filterFor(host, false, true)).toBe("none");
      expect(filterFor(host, true, true)).toBe("private-network");
    }
  });

  it("installs the home rule under the shipped policy", () => {
    expect(
      connectionFilterForBindHost("0.0.0.0", {
        privateNetworkOnly: false,
        cloudServices: privateBuildPolicy.cloudServices,
      }),
    ).toBe("home-network");
  });

  it("does not take a loosely spelled loopback address for a loopback bind", () => {
    expect(filterFor("0127.0.0.1", false)).toBe("home-network");
    expect(filterFor("127.1", false)).toBe("home-network");
  });
});

// Whether the server closed a connection with these ends.
const connect = (server: NodeHttp.Server, localAddress: string, remoteAddress: string) => {
  const socket = new NodeNet.Socket();
  Object.defineProperties(socket, {
    localAddress: { value: localAddress },
    remoteAddress: { value: remoteAddress },
  });
  server.emit("connection", socket);
  return socket.destroyed;
};
const silent = Logger.layer([], { mergeWithExisting: false });

describe("installConnectionFilter", () => {
  it.effect(
    "closes CGNAT and public peers of a shipped 0.0.0.0 listener, whatever its setting",
    () =>
      Effect.gen(function* () {
        for (const privateNetworkOnly of [false, true, undefined]) {
          const server = NodeHttp.createServer();
          expect(yield* installConnectionFilter(server, "0.0.0.0", { privateNetworkOnly })).toBe(
            "home-network",
          );
          expect({
            cgnat: connect(server, "192.168.1.20", "100.101.102.103"),
            tailnetLocal: connect(server, "100.101.102.103", "100.90.1.2"),
            public: connect(server, "192.168.1.20", "203.0.113.7"),
            proxyRange: connect(server, "198.18.0.1", "198.18.0.2"),
            lan: connect(server, "192.168.1.20", "192.168.1.31"),
            loopback: connect(server, "127.0.0.1", "127.0.0.1"),
          }).toEqual({
            cgnat: true,
            tailnetLocal: true,
            public: true,
            proxyRange: true,
            lan: false,
            loopback: false,
          });
        }
      }).pipe(Effect.provide(silent)),
  );

  it.effect("installs nothing on a loopback bind", () =>
    Effect.gen(function* () {
      const server = NodeHttp.createServer();
      const listeners = server.listenerCount("connection");
      expect(yield* installConnectionFilter(server, "127.0.0.1", {})).toBe("none");
      expect(server.listenerCount("connection")).toBe(listeners);
      expect(connect(server, "127.0.0.1", "203.0.113.7")).toBe(false);
    }),
  );

  it.live("serves this machine's IPv4 clients through a dual-stack :: listener", (ctx) =>
    Effect.gen(function* () {
      const server = NodeHttp.createServer((_request, response) => response.end("served"));
      yield* installConnectionFilter(server, "::", {});
      const port = yield* Effect.callback<number | null>((resume) => {
        server.once("error", () => resume(Effect.succeed(null)));
        server.listen(0, "::", () => {
          const address = server.address();
          resume(Effect.succeed(typeof address === "object" ? (address?.port ?? null) : null));
        });
      });
      // A host without IPv6 cannot bind `::` at all.
      if (port === null) return ctx.skip();
      yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
      const body = (host: string) =>
        Effect.callback<string>((resume) => {
          NodeHttp.get({ host, port, path: "/" }, (response) => {
            let text = "";
            response.on("data", (chunk) => (text += String(chunk)));
            response.on("end", () => resume(Effect.succeed(text)));
          }).on("error", (error) => resume(Effect.succeed(`refused: ${error.message}`)));
        });
      expect(yield* body("127.0.0.1")).toBe("served");
      expect(yield* body("::1")).toBe("served");
    }).pipe(Effect.scoped, Effect.provide(silent)),
  );
});

describe("checkHomeNetworkBindHost", () => {
  it.effect.each([
    undefined,
    "",
    "127.0.0.1",
    "127.0.0.2",
    "localhost",
    "::1",
    "[::1]",
    "0.0.0.0",
    "::",
    "[::]",
    "10.0.0.5",
    "172.20.1.1",
    "192.168.1.20",
  ])("lets the server listen on %s", (host) => checkHomeNetworkBindHost(host));

  it.effect.each([
    "100.101.102.103",
    "fd7a:115c:a1e0::1",
    "203.0.113.7",
    "198.18.0.1",
    "169.254.10.1",
    "0.1.2.3",
    "010.0.0.1",
    "fe80::1",
    "2001:db8::1",
    "devbox.local",
    "bb-1.tail1234.ts.net",
  ])("refuses to listen on %s, where the home rule would close every connection", (host) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkHomeNetworkBindHost(host));
      expect(error.message).toBe(
        `This build cannot listen on ${host}: use 127.0.0.1 for this machine only, or 0.0.0.0 or this machine's home-network IPv4 address (10.x, 172.16-31.x or 192.168.x) to add its home network.`,
      );
      // Upstream's behavior with cloud services on.
      yield* checkHomeNetworkBindHost(host, true);
    }),
  );
});

describe("checkedListener", () => {
  it.effect("refuses a tailnet bind host instead of handing back a listener", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkedListener("100.101.102.103", {}));
      expect(error._tag).toBe("HomeNetworkBindHostError");
      expect(error.message).toContain("This build cannot listen on 100.101.102.103");
    }),
  );

  it.effect("hands back a 0.0.0.0 listener that closes a CGNAT peer and keeps a LAN one", () =>
    Effect.gen(function* () {
      const { bindHost, withConnectionFilter } = yield* checkedListener("0.0.0.0", {});
      const created = NodeHttp.createServer();
      const server = withConnectionFilter(created);
      expect(bindHost).toBe("0.0.0.0");
      expect(server).toBe(created);
      expect({
        cgnat: connect(server, "192.168.1.20", "100.101.102.103"),
        lan: connect(server, "192.168.1.20", "192.168.1.31"),
      }).toEqual({ cgnat: true, lan: false });
    }).pipe(Effect.provide(silent)),
  );
});

describe("allowsTailscaleServe", () => {
  it("keeps Tailscale Serve off under the shipped policy, whatever the setting", () => {
    expect(allowsTailscaleServe(true)).toBe(false);
    expect(allowsTailscaleServe(true, false)).toBe(false);
    expect(allowsTailscaleServe(false, false)).toBe(false);
  });

  it("follows the setting when cloud services are on", () => {
    expect(allowsTailscaleServe(true, true)).toBe(true);
    expect(allowsTailscaleServe(false, true)).toBe(false);
  });
});

describe("closeNonPrivateNetworkConnections", () => {
  it.effect("logs the local and remote address of a connection it closes", () =>
    Effect.gen(function* () {
      const warnings: Array<Logger.Options<unknown>> = [];
      const server = NodeHttp.createServer();
      yield* closeNonPrivateNetworkConnections(server).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => warnings.push(entry))], {
            mergeWithExisting: false,
          }),
        ),
      );

      // An unconnected socket: Node reports neither address.
      const socket = new NodeNet.Socket();
      server.emit("connection", socket);

      expect(socket.destroyed).toBe(true);
      expect(warnings.map((entry) => entry.logLevel)).toEqual(["Warn"]);
      const line = Logger.formatLogFmt.log(warnings[0]!);
      expect(line).toMatch(/localAddress\W+undefined/);
      expect(line).toMatch(/remoteAddress\W+undefined/);
    }),
  );

  it.effect("closes what the given rule refuses", () =>
    Effect.gen(function* () {
      const server = NodeHttp.createServer();
      yield* closeNonPrivateNetworkConnections(server, () => false);
      const socket = new NodeNet.Socket();
      server.emit("connection", socket);
      expect(socket.destroyed).toBe(true);
    }),
  );

  it.effect("logs a flood of closed connections at most once a minute, with a count", () =>
    Effect.gen(function* () {
      const warnings: Array<Logger.Options<unknown>> = [];
      const server = NodeHttp.createServer();
      yield* closeNonPrivateNetworkConnections(server).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => warnings.push(entry))], {
            mergeWithExisting: false,
          }),
        ),
      );
      const sockets = Array.from({ length: 1000 }, () => new NodeNet.Socket());
      for (const socket of sockets) server.emit("connection", socket);
      yield* TestClock.adjust("1 minute");
      server.emit("connection", new NodeNet.Socket());

      expect(sockets.every((socket) => socket.destroyed)).toBe(true);
      expect(warnings).toHaveLength(2);
      expect(Logger.formatLogFmt.log(warnings[1]!)).toMatch(/closedSinceLastLog\W+999/);
    }),
  );
});

describe("headlessServeOutput", () => {
  const output = (serviceManaged: boolean, host?: string) =>
    Effect.gen(function* () {
      let issued = 0;
      const text = yield* headlessServeOutput({ serviceManaged }).pipe(
        Effect.updateService(ServerConfig.ServerConfig, (config) => ({ ...config, host })),
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              issueStartupPairingCredential: () =>
                Effect.sync(() => {
                  issued += 1;
                  return {
                    id: "startup",
                    credential: "FIXTURECODE1",
                    expiresAt: DateTime.makeUnsafe("2026-01-01T00:05:00Z"),
                  };
                }),
            }),
            Layer.mock(HttpServer.HttpServer)({
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
            }),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3code-startup-access-test-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
          ),
        ),
      );
      return { text, issued };
    });

  it.effect("prints pairing details for a server run in a terminal", () =>
    Effect.gen(function* () {
      const { text, issued } = yield* output(false);
      expect(issued).toBe(1);
      expect(text).toContain("Token: FIXTURECODE1");
      expect(text).toContain("#token=FIXTURECODE1");
    }),
  );

  it.effect("warns that a home-network address is unencrypted, without offering a tailnet", () =>
    Effect.gen(function* () {
      const { text } = yield* output(false, "192.168.1.42");
      expect(text).toContain("Connection string: http://192.168.1.42:3773");
      expect(text).toContain(
        [
          "Warning: this address uses plain HTTP, which is not encrypted. Anyone on the same",
          "network can read the token and control this machine. Use it on your home network only.",
        ].join("\n"),
      );
      expect(text).not.toMatch(/tailnet|tailscale|VPN/i);
      // Upstream's wording stays for a build with cloud services on.
      expect(plainHttpWarning(true).join(" ")).toContain("Use it over a VPN or tailnet you trust.");
      expect(plainHttpWarning(privateBuildPolicy.cloudServices)).toEqual(plainHttpWarning(false));
    }),
  );

  it.effect("prints the address and the pair command for the background service", () =>
    Effect.gen(function* () {
      const { text, issued } = yield* output(true);
      expect(issued).toBe(0);
      expect(text).not.toContain("oken");
      expect(text).toBe(
        [
          "T3 Code server is ready.",
          "Connection string: http://127.0.0.1:3773",
          "Run `t3 pair` on this machine to connect a device.",
          "",
        ].join("\n"),
      );
    }),
  );
});
