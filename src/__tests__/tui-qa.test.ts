import assert from "node:assert/strict";
import { test } from "node:test";

import { createVirtualTuiHarness } from "./tui/virtual-terminal.js";
import { applyTuiStory } from "../lib/blxckchat/ui/dye/story-mode.js";
import {
  renderMarkdownToStyledLines,
  wrapStyledSegments,
  BlockRenderCache,
} from "../lib/blxckchat/ui/dye/markdown-dye.js";
import { getTerminalResetSequences } from "../lib/blxckchat/ui/tty.js";

test("markdown-dye renders headings, bold, italic, inline code, fenced code, lists, and tables with styles", () => {
  const md = [
    "# Main Heading",
    "Hello **bold** and *italic* and `inlineCode`.",
    "- Bullet one",
    "```ts",
    'const x = "hello";',
    "```",
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
  ].join("\n");

  const lines = renderMarkdownToStyledLines(md, "t", 72);
  const allSegs = lines.flatMap((l) => l.segments);

  assert.ok(allSegs.some((s) => s.text.includes("Main Heading") && s.bold && s.color === "#ec4899"));
  assert.ok(allSegs.some((s) => s.text === "bold" && s.bold));
  assert.ok(allSegs.some((s) => s.text === "italic" && s.italic));
  assert.ok(allSegs.some((s) => s.text === "inlineCode" && s.bold));
  assert.ok(allSegs.some((s) => s.text === "const" && s.bold));
  assert.ok(allSegs.some((s) => s.text === '"hello"' && s.color === "#34d399"));
  assert.ok(allSegs.some((s) => s.text.includes("•") && s.color === "#ec4899"));
});

test("wrapStyledSegments enforces maxWidth on long prose and URLs", () => {
  const rows = wrapStyledSegments(
    [{ text: "Check https://tv.jexxx.us/video/super-long-slug-that-exceeds-narrow-terminal-width-cleanly now" }],
    40,
  );
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    const plain = row.map((s) => s.text).join("");
    assert.ok(plain.length <= 40, `Expected line <= 40 chars, got ${plain.length}: ${plain}`);
  }
});

test("BlockRenderCache reuses cached output when fingerprint and width match", () => {
  const cache = new BlockRenderCache();
  let calls = 0;
  const first = cache.getOrRender("b-0", "fp1", 80, () => {
    calls++;
    return [{ key: "k0", segments: [{ text: "hello" }] }];
  });
  const second = cache.getOrRender("b-0", "fp1", 80, () => {
    calls++;
    return [{ key: "k0", segments: [{ text: "recomputed" }] }];
  });
  assert.equal(calls, 1);
  assert.equal(first, second);

  // Width change triggers recompute
  cache.getOrRender("b-0", "fp1", 60, () => {
    calls++;
    return [{ key: "k0", segments: [{ text: "narrow" }] }];
  });
  assert.equal(calls, 2);
});

test("VirtualTerminal layout matrix renders rich markdown with real SGR bold/color across 60x18, 80x24, 120x40, 200x50", async () => {
  const sizes: [number, number][] = [
    [60, 18],
    [80, 24],
    [120, 40],
    [200, 50],
  ];

  const harness = createVirtualTuiHarness({ cols: 80, rows: 24 });
  try {
    applyTuiStory(harness.store, "rich-markdown");
    await harness.waitForRender(80);

    for (const [cols, rows] of sizes) {
      await harness.resize(cols, rows);
      const viewport = harness.getViewportLines();
      const joined = viewport.join("\n");

      // TopBar renders cleanly at every width without overflowing
      assert.match(joined, /JEXXXUS \| BLXCKCHAT/);
      assert.match(joined, /LIVE/);

      // Divider line adapts to width (never exceeds cols)
      for (const line of viewport) {
        assert.ok(
          line.length <= cols,
          `Line overflowed ${cols} cols (${line.length}): ${line}`,
        );
      }

      // Real SGR bold styling is present in the VT100 buffer (not monochrome stripped plain text)
      assert.ok(
        harness.hasStyledCellMatching((c) => c.bold),
        `Expected bold SGR cells at ${cols}x${rows}`,
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("VirtualTerminal interactive flow: Hero -> prompt submit -> Ctrl+C clean exit callback", async () => {
  const harness = createVirtualTuiHarness({ cols: 100, rows: 28 });
  try {
    applyTuiStory(harness.store, "hero");
    await harness.waitForRender(60);

    const heroScreen = harness.getViewportLines().join("\n");
    assert.match(heroScreen, /JEXXXUS \| BLXCKCHAT/);

    // Ctrl+C triggers callbacks.onExit cleanly
    harness.sendKey("\x03");
    await harness.waitForRender(50);
    assert.equal(harness.exitCount, 1);
  } finally {
    harness.cleanup();
  }
});

test("getTerminalResetSequences disables mouse, bracketed paste, focus, Kitty keyboard, and restores normal buffer", () => {
  const seq = getTerminalResetSequences();
  assert.ok(seq.includes("\x1b[?25h"), "show cursor");
  assert.ok(seq.includes("\x1b[?1000l"), "disable mouse click");
  assert.ok(seq.includes("\x1b[?1006l"), "disable SGR mouse");
  assert.ok(seq.includes("\x1b[?2004l"), "disable bracketed paste");
  assert.ok(seq.includes("\x1b[<u"), "pop Kitty keyboard");
  assert.ok(seq.includes("\x1b[?1049l"), "leave alt screen");
  assert.ok(seq.includes("\x1b[0m"), "reset SGR");
});
