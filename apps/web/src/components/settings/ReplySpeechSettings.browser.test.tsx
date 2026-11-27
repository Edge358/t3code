import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { ReplySpeechSettings } from "./ReplySpeechSettings";

it("explains each refused speech service address and saves none of them", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  using _bridge = stubGlobal("desktopBridge", { speakReply: async () => {} });
  await using screen = await render(<ReplySpeechSettings />, { router: false });
  const field = screen.getByRole("textbox", { name: "Speech service address" });

  for (const [address, reason] of [
    ["speaker", "Enter a full speech service address, such as http://127.0.0.1:8011/say."],
    ["file:///tmp/voice", "Use an HTTP or HTTPS speech service address without credentials."],
    ["http://8.8.8.8/say", "The speech service must be on this machine or your local network."],
  ] as const) {
    await field.fill(address);
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("status")).toHaveTextContent(reason);
  }
  expect(getClientSettings().speechServiceAddress).toBe("");
});
