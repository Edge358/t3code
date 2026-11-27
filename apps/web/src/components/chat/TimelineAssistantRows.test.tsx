import { EnvironmentId } from "@t3tools/contracts";
import { GTProvider, initializeGT } from "gt-react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { HtmlRenderTimelineRow } from "./TimelineAssistantRows";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";

// Unit tests load the server entry of gt-react, which has its own setup call.
initializeGT({ defaultLocale: "en", locales: ["en"] });

const row = {
  id: "visual",
  kind: "html-render",
  htmlRender: { attachmentId: "visual", title: "Chart", height: 300 },
} as Extract<TimelineRow, { kind: "html-render" }>;

function renderRow(renderHtmlRender: (() => ReactNode) | undefined): string {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <TimelineRowCtx
        value={
          {
            renderHtmlRender,
            activeThreadEnvironmentId: EnvironmentId.make("env"),
            threadRef: null,
            onAppFullscreenChange: () => {},
          } as never
        }
      >
        <HtmlRenderTimelineRow row={row} />
      </TimelineRowCtx>
    </GTProvider>,
  );
}

describe("HtmlRenderTimelineRow", () => {
  it("asks before mounting the agent-made page's frame", () => {
    const html = renderRow(undefined);
    expect(html).toContain("Show page");
    expect(html).not.toContain("<iframe");
  });

  it("does not ask for a page the surface only describes", () => {
    const html = renderRow(() => <p>Open this thread on Laptop to see this visual.</p>);
    expect(html).toContain("Open this thread on Laptop to see this visual.");
    expect(html).not.toContain("Show page");
  });
});
