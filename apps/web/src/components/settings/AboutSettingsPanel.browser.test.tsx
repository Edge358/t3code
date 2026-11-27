import type { DesktopCliCommandState, DesktopUpdateState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const testPolicy = vi.hoisted(() => ({ automaticAppUpdates: false }));
vi.mock("@t3tools/shared/privateBuildPolicy", () => ({ privateBuildPolicy: testPolicy }));
vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));

import { render, stubGlobal } from "../../../test/render";
import { AboutSettingsPanel } from "./SettingsPanels";

const updateState: DesktopUpdateState = {
  enabled: false,
  status: "disabled",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};
const cliCommandState: DesktopCliCommandState = {
  supported: true,
  installedPath: null,
  onPath: false,
  launcherPath: "/home/test/.t3/bin/t3",
};

it.each([false, true])(
  "offers the desktop Update track only while app updates are on (%s)",
  async (automaticAppUpdates) => {
    testPolicy.automaticAppUpdates = automaticAppUpdates;
    using _bridge = stubGlobal("desktopBridge", {
      getUpdateState: async () => updateState,
      onUpdateState: () => () => {},
      cliCommand: { getState: async () => cliCommandState },
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });
    await using screen = await render(<AboutSettingsPanel />, { router: "/settings/about" });

    // The desktop rows around it are there either way.
    await expect.element(screen.getByText("t3 command", { exact: true })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Update track" }).elements()).toHaveLength(
      automaticAppUpdates ? 1 : 0,
    );
  },
);
