// @effect-diagnostics nodeBuiltinImport:off - The private-network gate guards the node:http server.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  formatHostForUrl,
  isHomeLanIpv4Address,
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { privateBuildPolicy } from "@t3tools/shared/privateBuildPolicy";
import { QrCode } from "@t3tools/shared/qrCode";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as Schema from "effect/Schema";

import * as ServerConfig from "./config.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";

export interface HeadlessServeAccessInfo {
  readonly connectionString: string;
  readonly token: string;
  readonly pairingUrl: string;
}

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

export const isLoopbackHost = (host: string | undefined): boolean => {
  if (!host || host.length === 0) {
    return true;
  }

  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.startsWith("127.")
  );
};

/**
 * Container and VM networks (Docker, libvirt, VMware, VirtualBox, Hyper-V, and
 * macOS's `bridge100`+) have private addresses only this machine reaches. A
 * host bridge such as `br0` or Proxmox's `vmbr0` carries the LAN address, so
 * it stays listed.
 */
const VIRTUAL_INTERFACE =
  /^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|podman|cni|flannel|cali|lxcbr|lxdbr|bridge[1-9]\d\d)/;

// VirtualBox and VMware host-only adapters on Windows. Their names are mutable; Linux bridges can inherit these MACs.
export const WINDOWS_HOST_ADAPTER_MAC = /^(0a:00:27|00:50:56:c0:00):/i;

/**
 * systemd-nspawn's `ve-*`/`vz-*` and NixOS containers' `vb-*` name host-side
 * veths after the machine. Windows aliases are user-renameable, so these
 * prefixes only apply to Linux interface discovery.
 */
const LINUX_CONTAINER_INTERFACE = /^(ve-|vb-|vz-)/;

export const isVirtualInterface = (name: string, platform: NodeJS.Platform): boolean =>
  VIRTUAL_INTERFACE.test(name) || (platform === "linux" && LINUX_CONTAINER_INTERFACE.test(name));

/**
 * Loopback or private-range IPv4 (LAN, tailnet, CGNAT), not link-local, in
 * plain or IPv4-mapped IPv6 form.
 */
export const isPrivateNetworkAddress = (address: string): boolean => {
  const ipv4 = address.replace(/^::ffff:/i, "");
  return NodeNet.isIPv4(ipv4) && !ipv4.startsWith("169.254.") && isPrivateNetworkHost(ipv4);
};

/**
 * A private-network listener binds every interface but serves only
 * connections that stay on loopback, a LAN, or the tailnet. Both ends must be
 * private: a cloud VM or a router port forward hands public clients to a
 * private local address.
 */
export const acceptsPrivateNetworkConnection = (socket: {
  readonly localAddress?: string | undefined;
  readonly remoteAddress?: string | undefined;
}): boolean =>
  [socket.localAddress, socket.remoteAddress].every(
    (address) => address !== undefined && isPrivateNetworkAddress(address),
  );

// Strict dotted quads only: a looser parse reads `0127.0.0.1` as loopback, a resolver does not.
const isLoopbackIpv4Address = (address: string): boolean =>
  NodeNet.isIPv4(address) && address.startsWith("127.");

const isHomeNetworkAddress = (address: string | undefined): boolean => {
  if (address === undefined) return false;
  const ipv4 = address.replace(/^::ffff:/i, "");
  return isLoopbackIpv4Address(ipv4) || isHomeLanIpv4Address(ipv4);
};

/**
 * This build's network access serves a home LAN only: both ends are this machine's loopback or
 * a 10/8, 172.16/12 or 192.168/16 address. Tailnet, CGNAT, link-local, 0/8 and the 198.18/15
 * range proxy adapters use stay shut out. A dual-stack listener hands this machine's own
 * clients over as `::1`; no other IPv6 is served.
 */
export const acceptsHomeNetworkConnection = (socket: {
  readonly localAddress?: string | undefined;
  readonly remoteAddress?: string | undefined;
}): boolean => {
  const ends = [socket.localAddress, socket.remoteAddress];
  return ends.every((address) => address === "::1") || ends.every(isHomeNetworkAddress);
};

const bindsLoopbackOnly = (host: string | undefined): boolean => {
  if (host === undefined || host === "") return false;
  const name = host.toLowerCase();
  return name === "localhost" || name === "::1" || name === "[::1]" || isLoopbackIpv4Address(host);
};

/**
 * The rule a listener bound to `host` closes connections by. With cloud services off, only a
 * loopback bind goes without the home rule: a wildcard, an unset host, and a named address all
 * reach other machines.
 */
export const connectionFilterForBindHost = (
  host: string | undefined,
  options: { readonly privateNetworkOnly: boolean; readonly cloudServices: boolean },
): "home-network" | "private-network" | "none" => {
  if (!options.cloudServices && !bindsLoopbackOnly(host)) return "home-network";
  return options.privateNetworkOnly ? "private-network" : "none";
};

export class HomeNetworkBindHostError extends Schema.TaggedError<HomeNetworkBindHostError>()(
  "HomeNetworkBindHostError",
  { host: Schema.String },
) {
  override get message(): string {
    return `This build cannot listen on ${this.host}: use 127.0.0.1 for this machine only, or 0.0.0.0 or this machine's home-network IPv4 address (10.x, 172.16-31.x or 192.168.x) to add its home network.`;
  }
}

/**
 * With cloud services off, the home rule closes every connection to a tailnet, CGNAT, public or
 * IPv6 address and cannot vouch for where a name resolves, so such a bind is refused up front.
 */
export const checkHomeNetworkBindHost = (
  host: string | undefined,
  cloudServices: boolean = privateBuildPolicy.cloudServices,
): Effect.Effect<void, HomeNetworkBindHostError> =>
  cloudServices ||
  host === undefined ||
  host === "" ||
  bindsLoopbackOnly(host) ||
  isWildcardHost(host) ||
  isHomeLanIpv4Address(host)
    ? Effect.void
    : Effect.fail(new HomeNetworkBindHostError({ host }));

const CLOSED_CONNECTION_LOG_INTERVAL_NANOS = 60_000_000_000n;

/**
 * Closing is silent to the client, so closed connections are logged with both
 * addresses: the first at once, then at most one line a minute with a count, so
 * a connect flood from outside cannot grow the service log without bound.
 */
// Untraced: the captured context would otherwise tie every later warning to a span that ended at startup.
export const closeNonPrivateNetworkConnections = Effect.fnUntraced(function* (
  server: NodeHttp.Server,
  accepts: typeof acceptsPrivateNetworkConnection = acceptsPrivateNetworkConnection,
) {
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  let nextLogAt: bigint | undefined;
  let closedSinceLastLog = 0;
  server.on("connection", (socket) => {
    if (accepts(socket)) return;
    // Read before destroy: Node forgets localAddress once the handle closes.
    const addresses = { localAddress: socket.localAddress, remoteAddress: socket.remoteAddress };
    socket.destroy();
    runSync(
      Effect.gen(function* () {
        // Monotonic: a wall clock set backwards must not silence the warnings.
        const now = yield* Clock.monotonicTimeNanos;
        if (nextLogAt !== undefined && now < nextLogAt) {
          closedSinceLastLog += 1;
          return;
        }
        nextLogAt = now + CLOSED_CONNECTION_LOG_INTERVAL_NANOS;
        yield* Effect.logWarning("closed a connection outside the private network", {
          ...addresses,
          ...(closedSinceLastLog > 0 ? { closedSinceLastLog } : {}),
        });
        closedSinceLastLog = 0;
      }),
    );
  });
});

/** Installs the rule this build's listener, bound to `bindHost`, closes connections by. */
export const installConnectionFilter = Effect.fnUntraced(function* (
  server: NodeHttp.Server,
  bindHost: string | undefined,
  config: { readonly privateNetworkOnly?: boolean | undefined },
) {
  const filter = connectionFilterForBindHost(bindHost, {
    privateNetworkOnly: config.privateNetworkOnly === true,
    cloudServices: privateBuildPolicy.cloudServices,
  });
  if (filter === "home-network") {
    yield* closeNonPrivateNetworkConnections(server, acceptsHomeNetworkConnection);
  } else if (filter === "private-network") {
    yield* closeNonPrivateNetworkConnections(server);
  }
  return filter;
});

/**
 * Both listener guards in one step, so the server cannot bind without them: fails for a bind
 * host this build refuses, then hands back the host and the wrapper that installs its rule.
 */
export const checkedListener = Effect.fnUntraced(function* <Host extends string | undefined>(
  bindHost: Host,
  config: { readonly privateNetworkOnly?: boolean | undefined },
) {
  yield* checkHomeNetworkBindHost(bindHost);
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  return {
    bindHost,
    withConnectionFilter: <Server extends NodeHttp.Server>(server: Server): Server => {
      runSync(installConnectionFilter(server, bindHost, config));
      return server;
    },
  };
});

/** Whether the server may turn Tailscale Serve on: never while cloud services are off. */
export const allowsTailscaleServe = (
  enabled: boolean,
  cloudServices: boolean = privateBuildPolicy.cloudServices,
): boolean => enabled && cloudServices;

export const loopbackUrlHostForAddress = (address: NetAddress.InetAddress): string =>
  NetAddress.isUnspecified(address.address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));

const normalizeHost = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const isIpv4Family = (family: string | number): boolean => family === "IPv4" || family === 4;

const isIpv6Family = (family: string | number): boolean => family === "IPv6" || family === 6;

// A startup URL names the address the server bound; `localhost` can resolve to the other
// address family, where this server is not listening.
const loopbackAddressFor = (host: string | undefined): string =>
  host !== undefined && normalizeHost(host) === "::" ? "::1" : "127.0.0.1";

/** The origin a browser on this machine uses to reach a server bound to `host`. */
export const resolveLocalOrigin = (host: string | undefined, port: number): string =>
  `http://${formatHostForUrl(host && !isWildcardHost(host) ? normalizeHost(host) : loopbackAddressFor(host))}:${port}`;

const resolveHeadlessConnectionHost = (
  host: string | undefined,
  interfaces: NetworkInterfacesMap,
  privateNetworkOnly: boolean,
  platform: NodeJS.Platform,
  homeNetworkOnly: boolean,
): string => {
  if (!host) {
    return loopbackAddressFor(host);
  }

  if (!isWildcardHost(host)) {
    return normalizeHost(host);
  }

  // Either rule serves nearby devices only, which a container or VM switch address never reaches.
  const nearbyOnly = privateNetworkOnly || homeNetworkOnly;
  const interfaceEntries = Object.entries(interfaces).flatMap(([name, entries]) =>
    nearbyOnly && isVirtualInterface(name, platform) ? [] : (entries ?? []),
  );
  const externalIpv4Entries = interfaceEntries.filter(
    (entry) =>
      !entry.internal &&
      isIpv4Family(entry.family) &&
      // The home-network listener closes everything but a home-LAN address, so no other is offered.
      (!homeNetworkOnly || isHomeLanIpv4Address(entry.address)) &&
      (!privateNetworkOnly || isPrivateNetworkAddress(entry.address)) &&
      !(nearbyOnly && platform === "win32" && WINDOWS_HOST_ADAPTER_MAC.test(entry.mac)),
  );
  // A tailnet or other CGNAT address reaches fewer devices than the LAN one.
  const externalIpv4 = privateNetworkOnly
    ? (externalIpv4Entries.find((entry) => !isSharedAddressSpaceHost(entry.address)) ??
      externalIpv4Entries[0])
    : externalIpv4Entries[0];
  if (externalIpv4) {
    return externalIpv4.address;
  }
  // The home-network listener serves no IPv6 address but this machine's own.
  if (privateNetworkOnly || homeNetworkOnly) {
    return loopbackAddressFor(host);
  }

  const externalIpv6 = interfaceEntries.find(
    (entry) => !entry.internal && isIpv6Family(entry.family),
  );
  return externalIpv6 ? normalizeHost(externalIpv6.address) : loopbackAddressFor(host);
};

export const resolveHeadlessConnectionString = (
  host: string | undefined,
  port: number,
  options: {
    readonly interfaces?: NetworkInterfacesMap;
    readonly privateNetworkOnly?: boolean | undefined;
    readonly platform: NodeJS.Platform;
    /** Offer only addresses the home-network listener serves. On while cloud services are off. */
    readonly homeNetworkOnly?: boolean | undefined;
  },
): string => {
  const connectionHost = resolveHeadlessConnectionHost(
    host,
    options.interfaces ?? NodeOS.networkInterfaces(),
    options.privateNetworkOnly === true,
    options.platform,
    options.homeNetworkOnly ?? !privateBuildPolicy.cloudServices,
  );
  return `http://${formatHostForUrl(connectionHost)}:${port}`;
};

const resolveListeningPort = (address: unknown, fallbackPort: number): number => {
  if (
    typeof address === "object" &&
    address !== null &&
    "port" in address &&
    typeof address.port === "number"
  ) {
    return address.port;
  }
  return fallbackPort;
};

export const buildPairingUrl = (connectionString: string, token: string): string => {
  const url = new URL(connectionString);
  url.pathname = "/pair";
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["token", token]]).toString();
  return url.toString();
};

export const renderTerminalQrCode = (value: string, margin = 2): string => {
  const qrCode = QrCode.encodeText(value, QrCode.Ecc.MEDIUM);
  const rows: Array<string> = [];
  const isDark = (x: number, y: number): boolean =>
    x >= 0 && x < qrCode.size && y >= 0 && y < qrCode.size && qrCode.getModule(x, y);

  for (let y = -margin; y < qrCode.size + margin; y += 2) {
    let row = "";

    for (let x = -margin; x < qrCode.size + margin; x += 1) {
      const topDark = isDark(x, y);
      const bottomDark = isDark(x, y + 1);

      row += topDark ? (bottomDark ? "█" : "▀") : bottomDark ? "▄" : " ";
    }

    rows.push(row);
  }

  return rows.join("\n");
};

/** What `t3 serve` warns about a non-loopback address. With cloud services off no tailnet is served. */
export const plainHttpWarning = (cloudServices: boolean): ReadonlyArray<string> =>
  cloudServices
    ? [
        "Warning: this address uses plain HTTP. Anyone on the same network can read the",
        "token and control this machine. Use it over a VPN or tailnet you trust.",
      ]
    : [
        "Warning: this address uses plain HTTP, which is not encrypted. Anyone on the same",
        "network can read the token and control this machine. Use it on your home network only.",
      ];

const formatHeadlessServeOutput = (accessInfo: HeadlessServeAccessInfo): string =>
  [
    "T3 Code server is ready.",
    `Connection string: ${accessInfo.connectionString}`,
    `Token: ${accessInfo.token}`,
    `Pairing URL: ${accessInfo.pairingUrl}`,
    `App link: ${buildPairingAppLink(accessInfo.pairingUrl)}`,
    ...(isLoopbackHost(new URL(accessInfo.connectionString).hostname)
      ? []
      : ["", ...plainHttpWarning(privateBuildPolicy.cloudServices)]),
    "",
    renderTerminalQrCode(accessInfo.pairingUrl),
    "",
  ].join("\n");

const resolveServeConnectionString = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const httpServer = yield* HttpServer.HttpServer;
  const platform = yield* HostProcess.Platform;
  return resolveHeadlessConnectionString(
    serverConfig.host,
    resolveListeningPort(httpServer.address, serverConfig.port),
    { privateNetworkOnly: serverConfig.privateNetworkOnly, platform },
  );
});

const issueHeadlessServeAccessInfo = Effect.fn("issueHeadlessServeAccessInfo")(function* () {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const connectionString = yield* resolveServeConnectionString;
  const issued = yield* serverAuth.issueStartupPairingCredential();

  return {
    connectionString,
    token: issued.credential,
    pairingUrl: buildPairingUrl(connectionString, issued.credential),
  } satisfies HeadlessServeAccessInfo;
});

/**
 * What `t3 serve` prints once it is ready. A terminal gets pairing details. The background
 * service's output is its log file, so it gets the address and the command that pairs a device.
 */
export const headlessServeOutput = Effect.fn("headlessServeOutput")(function* (options: {
  readonly serviceManaged: boolean;
}) {
  if (!options.serviceManaged) {
    return formatHeadlessServeOutput(yield* issueHeadlessServeAccessInfo());
  }
  return [
    "T3 Code server is ready.",
    `Connection string: ${yield* resolveServeConnectionString}`,
    "Run `t3 pair` on this machine to connect a device.",
    "",
  ].join("\n");
});
