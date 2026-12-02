import React from "react";
import { Box, Text } from "@sauerapple/dye";

const PINK = "#ec4899";
const AMBER = "#fbbf24";
const ROSE = "#f87171";
const TEXT_MUTED = "#a3a3a3";
const BG = "#050505";

interface StatusBarProps {
  message: string;
  messageFocus?: boolean;
  terminalWidth?: number;
  scrollOffset?: number;
  usedTokens?: number;
  contextWindow?: number;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export const StatusBar: React.FC<StatusBarProps> = ({
  message,
  messageFocus,
  terminalWidth = 80,
  scrollOffset = 0,
  usedTokens = 0,
  contextWindow = 128_000,
}) => {
  const safeWidth = Math.max(40, terminalWidth);
  const pct = contextWindow > 0 ? Math.min(100, Math.round((usedTokens / contextWindow) * 100)) : 0;
  const meterColor = pct >= 90 ? ROSE : pct >= 70 ? AMBER : TEXT_MUTED;
  const meterText =
    usedTokens > 0
      ? `${formatCompactTokens(usedTokens)}/${formatCompactTokens(contextWindow)} (${pct}%)`
      : "";
  const scrollText = scrollOffset > 0 ? "↓ scrolled" : "";
  const rightParts = [scrollText, meterText].filter(Boolean);
  const rightCombined = rightParts.join(" · ");

  const prefixLen = messageFocus ? 11 : 3;
  const reserveRight = rightCombined.length > 0 ? rightCombined.length + 3 : 2;
  const maxLeftLen = Math.max(12, safeWidth - prefixLen - reserveRight);
  const displayMsg =
    message.length > maxLeftLen
      ? `${message.slice(0, Math.max(4, maxLeftLen - 1))}…`
      : message;

  const isWarning = message.toLowerCase().includes("esc again");

  return (
    <Box
      height={1}
      width={safeWidth}
      backgroundColor={BG}
      justifyContent="space-between"
      paddingRight={1}
    >
      <Text color={isWarning ? AMBER : TEXT_MUTED} bold={isWarning}>
        {messageFocus ? (
          <Text bold color={PINK}>
            {" "}● FOCUS ·{" "}
          </Text>
        ) : (
          <Text color={isWarning ? AMBER : PINK}> ● </Text>
        )}
        {displayMsg}
      </Text>
      {rightCombined.length > 0 && (
        <Text>
          {scrollText ? (
            <Text color={PINK} bold>
              {scrollText}
            </Text>
          ) : null}
          {scrollText && meterText ? <Text color="gray"> · </Text> : null}
          {meterText ? <Text color={meterColor}>{meterText}</Text> : null}
        </Text>
      )}
    </Box>
  );
};
