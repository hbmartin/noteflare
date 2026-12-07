export type ScrollDirection = { axis: "left" | "top"; sign: -1 | 1 };
export type FrameTime = { frame: number; time: number };
export type KeyboardScroll = ScrollDirection & {
  key: string;
  offset: number;
  pressed: FrameTime;
  released?: FrameTime;
  lastMovement?: FrameTime;
};

export type KeyboardScrollPolicy = {
  browser: "chromium" | "firefox" | "webkit" | "other";
  modifiedKeys: Partial<Record<number, readonly string[]>>;
};

const control = 1;
const alt = 2;
const command = 4;
const verticalArrows = ["ArrowUp", "ArrowDown"];
const arrows = [...verticalArrows, "ArrowLeft", "ArrowRight"];
const documentEdges = ["Home", "End"];

export const sidebarNavigationKeys = new Map<string, ScrollDirection>([
  ["ArrowUp", { axis: "top", sign: -1 }],
  ["ArrowDown", { axis: "top", sign: 1 }],
  ["ArrowLeft", { axis: "left", sign: -1 }],
  ["ArrowRight", { axis: "left", sign: 1 }],
  ["Home", { axis: "top", sign: -1 }],
  ["End", { axis: "top", sign: 1 }],
  ["PageUp", { axis: "top", sign: -1 }],
  ["PageDown", { axis: "top", sign: 1 }],
]);

function scrollBrowser(userAgent: string): KeyboardScrollPolicy["browser"] {
  if (/\b(?:Chrome|Chromium)\//.test(userAgent)) return "chromium";
  if (/\bGecko\//.test(userAgent)) return "firefox";
  if (/\bAppleWebKit\//.test(userAgent)) return "webkit";
  return "other";
}

export function keyboardScrollPolicy({
  userAgent,
  platform,
}: Pick<Navigator, "userAgent" | "platform">): KeyboardScrollPolicy {
  const browser = scrollBrowser(userAgent);
  const apple = /Mac|iPhone|iPad/.test(platform);
  const mac = /Mac/.test(platform);
  const macWebKit = browser === "webkit" && mac;
  const macFirefox = browser === "firefox" && mac;
  const desktopFirefox = browser === "firefox" && /^(Win|Linux)/.test(platform) && !userAgent.includes("Android");
  const controlArrows = macWebKit || desktopFirefox;
  return {
    browser,
    modifiedKeys: {
      [alt]: macWebKit || macFirefox ? arrows : verticalArrows,
      [control]: controlArrows ? [...documentEdges, ...verticalArrows] : documentEdges,
      [control | alt]: macWebKit ? verticalArrows : [],
      [command]: apple ? verticalArrows : [],
    },
  };
}

export function keyboardScrollDirection(
  {
    key,
    shiftKey,
    ctrlKey,
    altKey,
    metaKey,
  }: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">,
  { modifiedKeys }: KeyboardScrollPolicy,
): ScrollDirection | undefined {
  const modifiers = (ctrlKey ? control : 0) | (altKey ? alt : 0) | (metaKey ? command : 0);
  if (key === " " && !modifiers) return { axis: "top", sign: shiftKey ? -1 : 1 };
  if (shiftKey || (modifiers && !modifiedKeys[modifiers]?.includes(key))) return undefined;
  return sidebarNavigationKeys.get(key);
}

// Rendered frames keep a long task from aging a key while the browser cannot deliver scroll events.
function elapsed(since: FrameTime, frames: number, ms: number, now: FrameTime) {
  return now.frame - since.frame >= frames && now.time - since.time >= ms;
}

export function keyboardScrollEnded(
  { pressed, released, lastMovement }: KeyboardScroll,
  now: FrameTime,
  browser: KeyboardScrollPolicy["browser"],
) {
  if (elapsed(lastMovement ?? pressed, 6, 100, now)) return true;
  // Firefox can keep scrolling for a user-configured duration. WebKit can scroll until keyup.
  if (browser === "firefox") return false;
  const limitStart = browser === "webkit" ? released : pressed;
  return !!limitStart && elapsed(limitStart, 24, 400, now);
}
