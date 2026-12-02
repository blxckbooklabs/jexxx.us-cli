import blessed from "blessed";

import { buildStatusBarPlain } from "../renderer/plain-text.js";
import { THEME, TAG } from "../theme.js";

export interface StatusBarHandle {
  element: blessed.Widgets.BoxElement;
  setMessage: (text: string) => void;
  getMessage: () => string;
  getPlainText: () => string;
}

export interface StatusBarOptions {
  onUpdate?: () => void;
}

export function createStatusBar(
  screen: blessed.Widgets.Screen,
  options: StatusBarOptions = {},
): StatusBarHandle {
  let message = "? hotkeys · / commands · esc abort";

  const bar = blessed.box({
    parent: screen,
    bottom: 3,
    left: 0,
    width: "100%",
    height: 1,
    tags: true,
    style: {
      fg: THEME.textMuted,
      bg: THEME.bg,
    },
    content: "",
  });

  const render = (): void => {
    bar.setContent(
      ` ${TAG.pink}●${TAG.pinkEnd} ${TAG.muted}${message}${TAG.mutedEnd}`,
    );
    screen.render();
    options.onUpdate?.();
  };

  render();

  return {
    element: bar,
    setMessage(text: string) {
      message = text;
      render();
    },
    getMessage() {
      return message;
    },
    getPlainText() {
      return buildStatusBarPlain((screen.width as number) || 80, message);
    },
  };
}