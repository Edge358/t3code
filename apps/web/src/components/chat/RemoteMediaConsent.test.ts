import type { Element } from "hast";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "../../markdown/wordsHast";
import { renderHastWithIslands } from "./markdownIslands";
import { BlockedMediaElement, isUngatedMediaElement } from "./RemoteMediaConsent";

const REMOTE = "https://example.invalid/tracker.png";

function render(markdown: string, gated: boolean): string {
  const tree = wordsHast(markdown, {
    math: false,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  });
  return renderToStaticMarkup(
    createElement(
      Fragment,
      null,
      renderHastWithIslands(tree, {
        components: gated ? { source: BlockedMediaElement } : {},
        isIsland: (node: Element) =>
          node.tagName === "img" || (gated && isUngatedMediaElement(node)),
        staticElement: (node) => node,
        variant: "",
      }),
    ),
  );
}

describe("media the image gate cannot see", () => {
  it.each([
    `<picture><video><source srcset="${REMOTE}"></video><img src="local.png" alt="x"></picture>`,
    `<picture><unknown><source srcset="${REMOTE}"></unknown><img src="local.png" alt="x"></picture>`,
  ])("keeps a remote <source> from loading beside a local image: %s", (markdown) => {
    // The sanitizer unwraps the unknown parent, which puts the source back beside the image.
    expect(render(markdown, false)).toContain(REMOTE);

    const html = render(markdown, true);
    expect(html).not.toContain(REMOTE);
    expect(html).toContain('src="local.png"');
  });

  it.each([
    `<video src="${REMOTE}" poster="${REMOTE}"></video>`,
    `<audio src="${REMOTE}"></audio>`,
    `<iframe src="${REMOTE}"></iframe>`,
    `<object data="${REMOTE}"></object><embed src="${REMOTE}">`,
    `<link rel="stylesheet" href="${REMOTE}">`,
    `<svg><image href="${REMOTE}"/></svg>`,
    `<div style="background:url(${REMOTE})">x</div>`,
    `<table background="${REMOTE}"><tr><td>x</td></tr></table>`,
    `<input type="image" src="${REMOTE}">`,
    `<img src="local.png" srcset="${REMOTE} 2x">`,
  ])("renders no element that loads %s", (markdown) => {
    const html = render(markdown, true);
    // Escaped text may still show the address; no attribute may carry it.
    expect(html).not.toMatch(/=\s*"[^"]*example\.invalid/);
  });
});
