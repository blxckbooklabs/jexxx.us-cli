import React from "react";
import { Box, Text } from "@sauerapple/dye";

const PINK = "#ec4899";
const TEXT_MUTED = "#a3a3a3";
const BG = "#050505";

interface StatusBarProps {
  message: string;
  messageFocus?: boolean;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  message,
  messageFocus,
}) => {
  return (
    <Box height={1} backgroundColor={BG}>
      <Text color={TEXT_MUTED}>
        {messageFocus ? (
          <Text bold color={PINK}>
            {" "}● FOCUS ·{" "}
          </Text>
        ) : (
          <Text color={PINK}> ● </Text>
        )}
        {message}
      </Text>
    </Box>
  );
};
