import React from "react";
import { Box, Text } from "@sauerapple/dye";
import type { MessageStore } from "./message-store.js";
import { formatThinkingBlock } from "../components/thinking-block.js";
import { stripBlessedTags } from "../renderer/plain-text.js";
import { WORD, ROWS, PINK_LETTER_INDEX } from "../components/jexxxus-hero.js";
import { GLYPHS } from "../components/jexxxus-hero.js";
import {
  BlockRenderCache,
  renderMarkdownToStyledLines,
  wrapStyledSegments,
  type StyledRenderLine,
  type StyledSegment,
} from "./markdown-dye.js";
import { renderToolEntriesToStyledLines } from "./tool-cards.js";

const PINK = "#ec4899";
const TEXT = "#f5f5f5";
const TEXT_MUTED = "#a3a3a3";
const ERROR = "#f87171";

const LETTER_GAP = 1;

function stripTags(text: string): string {
  return stripBlessedTags(text);
}

/**
 * Build width-wrapped, styled render lines for all visible blocks,
 * using incremental per-block caching so streaming tokens only re-layout
 * the active block instead of the entire transcript.
 */
function buildRenderLines(
  store: MessageStore,
  termWidth: number,
  cache: BlockRenderCache,
): StyledRenderLine[] {
  const contentWidth = Math.max(24, termWidth - 4);
  const lines: StyledRenderLine[] = [];
  let thinkIdx = 0;

  for (let i = 0; i < store.blocks.length; i++) {
    const block = store.blocks[i];
    if (!block) continue;

    if (i > 0 && (block.type === "user" || block.type === "welcome")) {
      lines.push({
        key: `sep-${i}`,
        segments: [{ text: "", color: "gray" }],
        dim: true,
      });
    }

    switch (block.type) {
      case "hero":
        break;

      case "user": {
        const fingerprint = `user:${block.content}`;
        const cached = cache.getOrRender(`b-${i}`, fingerprint, contentWidth, () => {
          const out: StyledRenderLine[] = [
            {
              key: `user-hdr-${i}`,
              segments: [
                { text: "┃ ", color: PINK, bold: true },
                { text: "you", color: PINK, bold: true },
              ],
            },
          ];
          const prefix: StyledSegment = { text: "┃ ", color: PINK };
          let li = 0;
          for (const rawLine of block.content.replace(/\r\n/g, "\n").split("\n")) {
            const wrapped = wrapStyledSegments(
              [prefix, { text: rawLine, color: TEXT }],
              contentWidth,
              prefix,
            );
            for (const row of wrapped) {
              out.push({ key: `user-${i}-${li++}`, segments: row });
            }
          }
          return out;
        });
        lines.push(...cached);
        break;
      }

      case "assistant": {
        const rawBody =
          (block.assistantRaw && block.assistantRaw.length > 0
            ? block.assistantRaw
            : stripTags(block.content)) || "";
        const thinkState = (block.thinkingBlocks ?? [])
          .map((tb) => `${tb.id}:${tb.collapsed ? "c" : "e"}`)
          .join(",");
        const streamThinkPreview = block.isStreaming ? (block.streamThinkingRaw ?? "") : "";
        const focusKey =
          store.focusedThinkingIndex !== null ? `f${store.focusedThinkingIndex}` : "nf";
        const fingerprint = `assist:${block.isStreaming ? "s" : "f"}:${thinkState}:${streamThinkPreview.length}:${focusKey}:${rawBody}`;

        const startThinkIdx = thinkIdx;
        thinkIdx += block.thinkingBlocks?.length ?? 0;

        const cached = cache.getOrRender(`b-${i}`, fingerprint, contentWidth, () => {
          const out: StyledRenderLine[] = [];
          const hdrBar = "─".repeat(Math.max(8, Math.min(contentWidth - 16, 48)));
          out.push({
            key: `assist-hdr-${i}`,
            segments: [
              { text: "╭─ ", color: "gray", dim: true },
              { text: "blxckchat", color: PINK, bold: true },
              { text: ` ${hdrBar}`, color: "gray", dim: true },
            ],
          });

          if (block.isStreaming && block.streamThinkingRaw && block.streamThinkingRaw.trim().length > 0) {
            const firstThought =
              block.streamThinkingRaw
                .trim()
                .split("\n")
                .pop()
                ?.slice(0, Math.max(16, contentWidth - 18)) ?? "";
            out.push({
              key: `think-live-${i}`,
              segments: [
                { text: "  ◐ Thinking", color: PINK, bold: true },
                firstThought
                  ? { text: ` · ${firstThought}`, color: TEXT_MUTED, italic: true }
                  : { text: "…", color: TEXT_MUTED, italic: true },
              ],
            });
          }

          if (block.thinkingBlocks) {
            let localThink = startThinkIdx;
            for (const tb of block.thinkingBlocks) {
              const marker =
                localThink === store.focusedThinkingIndex ? "▸ " : "  ";
              if (tb.collapsed) {
                const firstLine = tb.content.trim().split("\n")[0]?.slice(0, Math.max(16, contentWidth - 18)) ?? "";
                out.push({
                  key: `think-${i}-${localThink}`,
                  segments: [
                    { text: `${marker}▸ thought`, color: TEXT_MUTED, dim: true, italic: true },
                    firstLine
                      ? { text: ` · ${firstLine}`, color: "gray", dim: true }
                      : { text: "", color: "gray", dim: true },
                  ],
                  dim: true,
                });
              } else {
                const plain = stripTags(formatThinkingBlock(tb));
                const tPrefix: StyledSegment = { text: "  │ ", color: "gray", dim: true };
                let ti = 0;
                for (const tl of plain.split("\n")) {
                  for (const row of wrapStyledSegments(
                    [tPrefix, { text: tl, color: TEXT_MUTED, italic: true }],
                    contentWidth,
                    tPrefix,
                  )) {
                    out.push({ key: `think-${i}-${localThink}-${ti++}`, segments: row, dim: true });
                  }
                }
              }
              localThink++;
            }
          }

          if (rawBody.length > 0) {
            out.push(
              ...renderMarkdownToStyledLines(rawBody, `assist-${i}`, contentWidth),
            );
          }

          const footBar = "─".repeat(Math.max(8, Math.min(contentWidth - 4, 28)));
          out.push({
            key: `assist-foot-${i}`,
            segments: [{ text: `╰${footBar}`, color: "gray", dim: true }],
            dim: true,
          });
          return out;
        });

        lines.push(...cached);
        break;
      }

      case "tool": {
        if (block.toolEntries) {
          const fp = `tool:${store.toolsExpanded ? "exp" : "col"}:${block.toolEntries
            .map((t) => `${t.toolName}:${t.status}:${t.durationMs ?? 0}:${t.result.length}`)
            .join("|")}`;
          const cached = cache.getOrRender(`b-${i}`, fp, contentWidth, () =>
            renderToolEntriesToStyledLines(
              block.toolEntries!,
              `tool-${i}`,
              contentWidth,
              store.toolsExpanded,
            ),
          );
          lines.push(...cached);
        }
        break;
      }

      case "error": {
        const plain = stripTags(block.content);
        const prefix: StyledSegment = { text: "⚡ ", color: ERROR, bold: true };
        let li = 0;
        for (const rawLine of plain.split("\n")) {
          for (const row of wrapStyledSegments(
            [prefix, { text: rawLine, color: ERROR }],
            contentWidth,
            { text: "   ", color: ERROR },
          )) {
            lines.push({ key: `err-${i}-${li++}`, segments: row });
          }
        }
        break;
      }

      case "system": {
        const plain = stripTags(block.content);
        const prefix: StyledSegment = { text: " · ", color: "gray", dim: true };
        let li = 0;
        for (const row of wrapStyledSegments(
          [prefix, { text: plain, color: TEXT_MUTED, dim: true }],
          contentWidth,
          { text: "   ", color: "gray", dim: true },
        )) {
          lines.push({ key: `sys-${i}-${li++}`, segments: row, dim: true });
        }
        break;
      }
    }
  }

  return lines;
}

interface HeroRow {
  key: string;
  segments: { text: string; color: string }[];
}

const HeroCentered: React.FC<{ content: string }> = ({ content }) => {
  const rows: HeroRow[] = [];

  for (let r = 0; r < ROWS; r++) {
    const segments: { text: string; color: string }[] = [];
    for (let li = 0; li < WORD.length; li++) {
      const ch = WORD[li] as string;
      const glyph = GLYPHS[ch]?.[r] ?? "";
      segments.push({ text: glyph, color: PINK_LETTER_INDEX.has(li) ? PINK : TEXT });
      if (li < WORD.length - 1) segments.push({ text: " ".repeat(LETTER_GAP), color: TEXT });
    }
    rows.push({ key: `hero-logo-${r}`, segments });
  }

  const plain = stripTags(content);
  const extraLines = plain.split("\n").slice(ROWS).filter((l) => l.length > 0);

  return (
    <Box flexGrow={1} flexDirection="column" justifyContent="center">
      {rows.map((row) => (
        <Box key={row.key} width="100%" justifyContent="center">
          <Text>
            {row.segments.map((seg, si) => (
              <Text key={si} color={seg.color}>
                {seg.text}
              </Text>
            ))}
          </Text>
        </Box>
      ))}
      <Box height={1} />
      {extraLines.map((line, li) => (
        <Box key={`hero-extra-${li}`} width="100%" justifyContent="center">
          <Text color={TEXT_MUTED} dimColor>
            {line.trim()}
          </Text>
        </Box>
      ))}
    </Box>
  );
};

interface MessageViewProps {
  store: MessageStore;
  scrollOffset: number;
  onScroll: (offset: number) => void;
  terminalWidth: number;
  terminalHeight: number;
  viewportHeight?: number | undefined;
}

export const MessageView: React.FC<MessageViewProps> = ({
  store,
  scrollOffset,
  terminalWidth,
  terminalHeight,
  viewportHeight,
}) => {
  const cacheRef = React.useRef<BlockRenderCache | null>(null);
  if (!cacheRef.current) {
    cacheRef.current = new BlockRenderCache();
  }

  const soleHero =
    store.blocks.length === 1 && store.blocks[0]?.type === "hero"
      ? store.blocks[0]
      : null;

  const viewHeight = Math.max(1, viewportHeight ?? terminalHeight - 6);
  const storeVersion = store.getSnapshot();

  const renderLines = React.useMemo(
    () => buildRenderLines(store, terminalWidth, cacheRef.current!),
    [store, storeVersion, terminalWidth],
  );

  if (soleHero) {
    return <HeroCentered content={soleHero.content} />;
  }

  const totalLines = renderLines.length;
  const maxScrollOffset = Math.max(0, totalLines - viewHeight);
  const clampedScrollOffset = Math.min(scrollOffset, maxScrollOffset);
  const visibleEnd = totalLines - clampedScrollOffset;
  const visibleStart = Math.max(0, visibleEnd - viewHeight);

  const visibleLines = renderLines.slice(
    visibleStart,
    Math.min(renderLines.length, visibleEnd),
  );

  return (
    <Box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
      {visibleLines.map((line) => (
        <Text key={line.key} dimColor={Boolean(line.dim)}>
          {line.segments.map((seg, si) => (
            <Text
              key={si}
              color={seg.color ?? TEXT}
              bold={Boolean(seg.bold)}
              italic={Boolean(seg.italic)}
              dimColor={Boolean(seg.dim)}
            >
              {seg.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
};
