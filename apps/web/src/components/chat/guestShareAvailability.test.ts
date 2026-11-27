import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const testPolicy = vi.hoisted(() => ({ cloudServices: false }));
vi.mock("@t3tools/shared/privateBuildPolicy", () => ({ privateBuildPolicy: testPolicy }));

vi.mock("~/state/presentation", () => ({
  environmentPresentations: {
    serverConfigsAtom: Atom.make(
      new Map([["guest-share", { settings: { guestSharingEnabled: true } }]]),
    ),
  },
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: { createGuestShare: { permissionAtom: () => Atom.make(true) } },
}));

import { canShareWithGuestAtom } from "./guestShareAvailability";

it.each([
  { cloudServices: false, offered: false },
  { cloudServices: true, offered: true },
])(
  "offers guest sharing with a saved setting on only when cloud services are $cloudServices",
  ({ cloudServices, offered }) => {
    testPolicy.cloudServices = cloudServices;
    const registry = AtomRegistry.make();
    expect(registry.get(canShareWithGuestAtom(EnvironmentId.make("guest-share")))).toBe(offered);
  },
);
