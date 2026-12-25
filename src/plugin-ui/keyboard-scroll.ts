export type ScrollDirection = { axis: "left" | "top"; sign: -1 | 1 };
export type FrameTime = { frame: number; time: number };
export type KeyboardScroll = ScrollDirection & {
  key: string;
  // macOS sends no keyup for a key released while Cmd is held.
  commandHeld: boolean;
  offset: number;
  pressed: FrameTime;
  released?: FrameTime;
  lastMovement?: FrameTime;
  // When the browser reported the end of the scroll.
  ended?: FrameTime;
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
  // Headless Chromium reports HeadlessChrome/.
  if (/(?:Chrome|Chromium)\//.test(userAgent)) return "chromium";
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
  // Unix desktops other than macOS share Linux's bindings.
  const desktopFirefox = browser === "firefox" && !apple && !userAgent.includes("Android");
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

type Budget = { frames: number; ms: number };
// A key that has moved nothing for this long has stopped scrolling.
const keyboardScrollIdle: Budget = { frames: 6, ms: 100 };
// Chromium animates a key's scroll for about 150 ms. WebKit's limit starts at keyup.
const keyboardScrollLimit: Budget = { frames: 24, ms: 400 };
// Firefox animates for a user-configured duration, and WebKit can miss a keyup. Movement that keeps a key
// active this long after its last keydown can be a drag. It also outlasts macOS's longest key-repeat delay.
const extendedKeyboardScrollLimit: Budget = { frames: 120, ms: 2000 };

// Rendered frames keep a long task from aging a key while the browser cannot deliver scroll events.
function elapsed(since: FrameTime, { frames, ms }: Budget, now: FrameTime) {
  return now.frame - since.frame >= frames && now.time - since.time >= ms;
}

export function keyboardScrollEnded(
  { pressed, released, lastMovement, ended }: KeyboardScroll,
  now: FrameTime,
  browser: KeyboardScrollPolicy["browser"],
) {
  // Chromium can report the end before the last scroll event of the same frame.
  if (ended && now.frame > ended.frame) return true;
  if (elapsed(lastMovement ?? pressed, keyboardScrollIdle, now)) return true;
  // WebKit can scroll until keyup.
  if (browser === "webkit" && released) return elapsed(released, keyboardScrollLimit, now);
  const extended = browser === "firefox" || browser === "webkit";
  return elapsed(pressed, extended ? extendedKeyboardScrollLimit : keyboardScrollLimit, now);
}

// Cmd's own keyup ends the keys pressed with it.
export function keyReleasesScroll(
  { key, commandHeld }: Pick<KeyboardScroll, "key" | "commandHeld">,
  event: Pick<KeyboardEvent, "code" | "key">,
) {
  return key === (event.code || event.key) || (commandHeld && event.key === "Meta");
}
