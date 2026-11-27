import { describe, expect, it } from "vite-plus/test";

import { cn } from "./utils";

describe("cn", () => {
  it("keeps a background color next to a composer seam background image", () => {
    expect(cn("dark:before:bg-transparent dark:before:bg-composer-seam-below")).toBe(
      "dark:before:bg-transparent dark:before:bg-composer-seam-below",
    );
  });

  it("keeps the Conversation size when a caller changes only the line height", () => {
    const markdownRoot = "text-chat-body leading-relaxed";

    expect(cn(markdownRoot, "leading-(--text-sm--line-height)")).toBe(
      "text-chat-body leading-(--text-sm--line-height)",
    );
    expect(cn(markdownRoot, "text-sm")).toBe("text-sm");
  });
});
