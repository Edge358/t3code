import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const startTurn = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => startTurn) as never,
}));

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { snapshotComposerSend } from "../ChatView.logic";
import { useMultipleModelSend } from "./useMultipleModelSend";

const environmentId = EnvironmentId.make("fanout-environment");
const projectId = ProjectId.make("fanout-project");
const threadId = ThreadId.make("fanout-thread");
const draftId = DraftId.make("fanout-draft");
const routeThreadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
const selections = ["luna", "sol"].map((model) =>
  createModelSelection(ProviderInstanceId.make("codex"), model),
);
const project = {
  id: projectId,
  environmentId,
  title: "Fanout",
  workspaceRoot: "/workspace/fanout",
} as EnvironmentProject;

type Send = ReturnType<typeof useMultipleModelSend>;

function Harness({ sendRef }: { readonly sendRef: { current: Send | null } }) {
  const send = useMultipleModelSend({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef: { current: routeThreadKey },
    draftId,
    composerDraftTarget: draftId,
    composerRef: { current: null },
    promptRef: { current: "Compare these" },
    runtimeMode: "full-access",
    startFromOrigin: false,
    worktreeRepositories: undefined,
    resetLocalDispatch: () => {},
    setThreadError: () => {},
  });
  return (
    <button type="button" ref={() => void (sendRef.current = send)}>
      harness
    </button>
  );
}

it.each([
  { result: "drops its title", outcome: "every model started", failing: null },
  { result: "keeps its title for the retry", outcome: "one model failed", failing: "sol" },
])("a renamed draft $result after a multiple-model send where $outcome", async ({ failing }) => {
  const titleAfter = failing === null ? undefined : "Release notes";
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  initial.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
    threadId,
  });
  initial.setDraftThreadContext(draftId, { title: "Release notes" });
  initial.setPrompt(draftId, "Compare these");
  startTurn
    .mockReset()
    .mockImplementation(async ({ input }) =>
      input.modelSelection.model === failing
        ? AsyncResult.failure(Cause.fail(new Error("refused")))
        : AsyncResult.success(undefined),
    );
  const sendRef: { current: Send | null } = { current: null };
  await using _screen = await render(<Harness sendRef={sendRef} />);

  await sendRef.current!({
    threadId,
    project,
    branch: "main",
    selections,
    targets: selections.map((selection) => ({ selection, text: "Compare these" })),
    sendSnapshot: snapshotComposerSend({
      prompt: "Compare these",
      images: [],
      files: [],
      terminalContexts: [],
      sendableTerminalContexts: [],
      previewAnnotations: [],
      reviewComments: [],
      threadContexts: [],
      environmentContexts: [],
      replyTo: null,
    }),
    createdAt: "2026-11-26T00:00:00.000Z",
    attachmentsPromise: Promise.resolve([]),
    usesAttachmentUploads: false,
    readFileBlockReason: () => null,
    buildOutgoingMessageContext: () => undefined,
    isCurrentSend: () => true,
    draftChangedDuringPreparation: () => false,
  });

  expect(startTurn).toHaveBeenCalledTimes(2);
  // Every started thread carries the custom title.
  expect(startTurn.mock.calls.map(([call]) => call.input.bootstrap.createThread.title)).toEqual([
    "Release notes",
    "Release notes",
  ]);
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  expect(session).toBeDefined();
  expect(session?.title).toBe(titleAfter);
});
