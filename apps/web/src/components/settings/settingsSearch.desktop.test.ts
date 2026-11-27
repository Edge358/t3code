import { expect, it, vi } from "vite-plus/test";

const testPolicy = vi.hoisted(() => ({ automaticAppUpdates: false }));
vi.mock("@t3tools/shared/privateBuildPolicy", () => ({ privateBuildPolicy: testPolicy }));
vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

import { searchSettings } from "./settingsSearch";

it("finds the desktop Update track row only while app updates are on", () => {
  const ids = (query: string) => searchSettings(query).map((item) => item.id);

  testPolicy.automaticAppUpdates = false;
  expect(ids("update track")).not.toContain("update-track");
  expect(ids("t3 command")).toContain("cli-command");

  testPolicy.automaticAppUpdates = true;
  expect(ids("update track")).toContain("update-track");
});
