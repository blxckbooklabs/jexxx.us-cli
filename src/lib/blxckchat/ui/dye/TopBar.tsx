import React from "react";
import { Box, Text } from "@sauerapple/dye";

const PINK = "#ec4899";
const TEXT = "#f5f5f5";
const TEXT_MUTED = "#a3a3a3";
const BG = "#050505";

interface TopBarProps {
  subtitle: string;
  glitchSeed: number;
}

export const TopBar: React.FC<TopBarProps> = ({ subtitle }) => {
  const model = subtitle.length > 48 ? `${subtitle.slice(0, 45)}…` : subtitle;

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
      <Text color="gray">{"─".repeat(72)}</Text>
    </Box>
  );
};
