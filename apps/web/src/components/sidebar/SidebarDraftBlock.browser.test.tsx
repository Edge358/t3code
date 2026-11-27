import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
}) {
  const routeDraftId = props.routeDraftId ?? null;
  const terminalLabels = props.terminalLabels ?? NO_TERMINAL_LABELS;
  const draftIds = useSidebarDrafts(null);
  return (
    <SidebarDraftBlock
      draftIds={draftIds}
      terminalLabels={terminalLabels}
      jumpLabelByDraftId={null}
      projectByKey={new Map()}
      projectDisplayNameByKey={new Map()}
      routeDraftId={routeDraftId}
      onNavigateToDraft={vi.fn()}
      onDraftContextMenu={vi.fn()}
    />
  );
}

it("preserves draft titles through prompt edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("New thread, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("New thread, Unsent draft");

  await act(() =>
    initial.markDraftThreadPromoting(draftId, scopeThreadRef(environmentId, threadId)),
  );
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("New thread, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it.each([
  { shown: "New thread", terminalLabel: null },
  { shown: "dev", terminalLabel: "dev" },
])(
  "saves a rename only when it changes the shown name '$shown', and an empty one clears it",
  async ({ shown, terminalLabel }) => {
    const initial = useComposerDraftStore.getState();
    using _store = {
      [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
    };
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
    const environmentId = EnvironmentId.make("draft-rename-environment");
    const draftId = DraftId.make("draft-rename");
    initial.setProjectDraftThreadId(
      scopeProjectRef(environmentId, ProjectId.make("draft-rename-project")),
      draftId,
      { threadId: ThreadId.make("draft-rename-thread") },
    );
    const terminalLabels = new Map(
      terminalLabel === null ? [] : [[`${environmentId}:draft-rename-thread`, terminalLabel]],
    );
    await using screen = await render(
      <>
        <ul>
          <DraftBlock terminalLabels={terminalLabels} />
        </ul>
        <div tabIndex={0}>Outside rename</div>
      </>,
    );
    const row = screen.getByTestId("sidebar-draft-row");
    const field = screen.getByRole("textbox", { name: "Thread title" });
    const savedTitle = () => useComposerDraftStore.getState().getDraftSession(draftId)?.title;

    // The double-click that opens a draft also opens the field; leaving it saves nothing.
    await row.dblClick();
    await expect.element(field).toHaveValue(shown);
    await screen.getByText("Outside rename").click();
    await expect.element(field).not.toBeInTheDocument();
    expect(savedTitle()).toBeUndefined();

    await row.dblClick();
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(field).not.toBeInTheDocument();
    expect(savedTitle()).toBeUndefined();

    await row.dblClick();
    await field.fill("Release notes");
    await userEvent.keyboard("{Enter}");
    await expect.element(row).toHaveAccessibleName("Release notes, Unsent draft");
    expect(savedTitle()).toBe("Release notes");

    await row.dblClick();
    await field.fill("");
    await userEvent.keyboard("{Enter}");
    await expect.element(row).toHaveAccessibleName(`${shown}, Unsent draft`);
    expect(savedTitle()).toBeUndefined();
  },
);

it("names an untitled draft after its terminal and keeps other empty drafts listed", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-terminal-environment");
  const terminalDraftId = DraftId.make("draft-with-terminal");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("terminal-project")),
    terminalDraftId,
    { threadId: ThreadId.make("terminal-thread") },
  );
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("idle-project")),
    DraftId.make("draft-without-terminal"),
    { threadId: ThreadId.make("idle-thread") },
  );

  const terminalLabels = new Map([[`${environmentId}:terminal-thread`, "dev"]]);
  const block = (routeDraftId: string | null) => (
    <ul>
      <DraftBlock routeDraftId={routeDraftId} terminalLabels={terminalLabels} />
    </ul>
  );
  await using screen = await render(block(terminalDraftId));
  const rows = screen.getByTestId("sidebar-draft-row");
  const terminalRow = screen.getByRole("button", { name: "dev, Unsent draft", exact: true });
  const idleRow = screen.getByRole("button", { name: "New thread, Unsent draft", exact: true });
  await expect.element(terminalRow).toBeInTheDocument();
  await expect.element(idleRow).toBeInTheDocument();
  expect(rows.elements()).toHaveLength(2);

  await screen.rerender(block(null));
  await expect.element(terminalRow).toBeInTheDocument();
  await expect.element(idleRow).toBeInTheDocument();
  expect(rows.elements()).toHaveLength(2);
});
