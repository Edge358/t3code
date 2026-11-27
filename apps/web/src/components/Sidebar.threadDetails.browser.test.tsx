import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("keeps new thread details closed when the main sidebar collapses and reopens", async () => {
  const thread = threadWithHistory("thread-a", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  useRightPanelStore.getState().removeThread(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const container = document.createElement("div");
  container.style.cssText = "height: 900px; width: 1200px;";
  await using _app = await render(<AppRoot router={router} />, {
    container,
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const toggle = page.getByRole("button", { name: "Toggle main sidebar", exact: true });
  const detailsPanel = () => document.querySelector("[data-thread-details-panel]");
  const sidebarGapWidth = () =>
    document
      .querySelector('[data-slot="sidebar"][data-side="left"] [data-slot="sidebar-gap"]')
      ?.getBoundingClientRect().width;
  const openWidth = sidebarGapWidth();
  expect(openWidth).toBeGreaterThan(0);
  // The chat area resizes with the sidebar, so wait for the width to land before looking.
  const toggleSidebar = async (expectedWidth: number | undefined) => {
    await userEvent.click(toggle);
    await vi.waitFor(() => expect(sidebarGapWidth()).toBe(expectedWidth));
    await act(() => {});
  };

  expect(detailsPanel()).toBeNull();
  await toggleSidebar(0);
  expect(detailsPanel()).toBeNull();
  await toggleSidebar(openWidth);
  expect(detailsPanel()).toBeNull();

  await toggleSidebar(0);
  const detailsToggle = page.getByRole("button", {
    name: "Toggle thread details panel",
    exact: true,
  });
  await userEvent.click(detailsToggle);
  await expect.element(page.getByRole("region", { name: "Thread details" })).toBeVisible();
  await userEvent.click(detailsToggle);
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .not.toBeInTheDocument();
  await toggleSidebar(openWidth);
  expect(detailsPanel()).toBeNull();
});
