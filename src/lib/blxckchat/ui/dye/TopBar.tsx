import React from "react";
import { Box, Text } from "@sauerapple/dye";

const PINK = "#ec4899";
const TEXT = "#f5f5f5";
const TEXT_MUTED = "#a3a3a3";
const BG = "#050505";

interface TopBarProps {
  subtitle: string;
  glitchSeed: number;
  terminalWidth?: number;
}

export const TopBar: React.FC<TopBarProps> = ({
  subtitle,
  terminalWidth = 80,
}) => {
  const safeWidth = Math.max(40, terminalWidth);
  // Reserve space for " JEXXXUS | BLXCKCHAT · " (23) + "  ● LIVE" (8) + 2 padding
  const maxModelLen = Math.max(10, safeWidth - 34);
  const model =
    subtitle.length > maxModelLen
      ? `${subtitle.slice(0, Math.max(4, maxModelLen - 1))}…`
      : subtitle;
  const divider = "─".repeat(Math.max(20, safeWidth - 2));

  return (
    <Box flexDirection="column" height={2} marginTop={1} backgroundColor={BG}>
      <Text bold color={TEXT}>
        <Text bold color={PINK}>
          {" "}JEXXXUS | BLXCKCHAT
        </Text>
        <Text color="gray"> · </Text>
        <Text color={TEXT_MUTED}>{model}</Text>
        <Text color={PINK}>  ● LIVE</Text>
      </Text>
      <Text color="gray">{" "}{divider}</Text>
    </Box>
  );
};
