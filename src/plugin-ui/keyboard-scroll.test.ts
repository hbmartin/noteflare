import { describe, expect, it } from "vitest";
import {
  keyboardScrollDirection,
  keyboardScrollEnded,
  keyboardScrollPolicy,
  type KeyboardScroll,
} from "./keyboard-scroll";

const chromium = { userAgent: "Mozilla/5.0 AppleWebKit/537.36 Chrome/156.0.0.0 Safari/537.36", platform: "MacIntel" };
const firefox = { userAgent: "Mozilla/5.0 Gecko/20100101 Firefox/157.0", platform: "MacIntel" };
const webkit = { userAgent: "Mozilla/5.0 AppleWebKit/605.1.15 Version/27.2 Safari/605.1.15", platform: "MacIntel" };

describe("keyboard scroll direction", () => {
  it.each([
    [chromium, "ArrowDown", { ctrlKey: true }, undefined],
    [chromium, "ArrowRight", { altKey: true }, undefined],
    [chromium, "ArrowUp", { altKey: true }, { axis: "top", sign: -1 }],
    [chromium, "End", { ctrlKey: true }, { axis: "top", sign: 1 }],
    [chromium, "ArrowDown", { metaKey: true }, { axis: "top", sign: 1 }],
    [firefox, "ArrowRight", { altKey: true }, { axis: "left", sign: 1 }],
    [firefox, "ArrowDown", { ctrlKey: true }, undefined],
    [{ ...firefox, platform: "Win32" }, "ArrowDown", { ctrlKey: true }, { axis: "top", sign: 1 }],
    [{ ...firefox, platform: "Linux x86_64" }, "ArrowUp", { ctrlKey: true }, { axis: "top", sign: -1 }],
    [webkit, "ArrowDown", { ctrlKey: true }, { axis: "top", sign: 1 }],
    [webkit, "ArrowUp", { ctrlKey: true, altKey: true }, { axis: "top", sign: -1 }],
    [webkit, "ArrowLeft", { altKey: true }, { axis: "left", sign: -1 }],
    [webkit, "ArrowLeft", { altKey: true, shiftKey: true }, undefined],
    [webkit, "ArrowDown", { altKey: true, metaKey: true }, undefined],
    [{ ...chromium, platform: "Win32" }, "ArrowDown", { metaKey: true }, undefined],
    [chromium, " ", { shiftKey: true }, { axis: "top", sign: -1 }],
    [chromium, " ", { ctrlKey: true }, undefined],
  ] as const)("recognizes the native direction for %j using %s with %j", (navigator, key, modifiers, direction) => {
    const event = { key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...modifiers };
    expect(keyboardScrollDirection(event, keyboardScrollPolicy(navigator))).toEqual(direction);
  });
});

const arrowDown: KeyboardScroll = {
  key: "ArrowDown",
  axis: "top",
  sign: 1,
  offset: 0,
  pressed: { frame: 0, time: 0 },
};

describe("keyboard scroll lifetime", () => {
  it("waits for frames as well as time before giving up on a slow start", () => {
    expect(keyboardScrollEnded(arrowDown, { frame: 1, time: 250 }, "chromium")).toBe(false);
    expect(keyboardScrollEnded(arrowDown, { frame: 10, time: 70 }, "chromium")).toBe(false);
    expect(keyboardScrollEnded(arrowDown, { frame: 6, time: 250 }, "chromium")).toBe(true);
  });

  it("allows a brief drag after keyboard movement has gone idle and before the Chromium cap", () => {
    const scroll = { ...arrowDown, lastMovement: { frame: 9, time: 150 } };
    expect(keyboardScrollEnded(scroll, { frame: 14, time: 255 }, "chromium")).toBe(false);
    expect(keyboardScrollEnded(scroll, { frame: 20, time: 330 }, "chromium")).toBe(true);
  });

  it("bounds continuous ambiguous movement in Chromium", () => {
    const scroll = { ...arrowDown, lastMovement: { frame: 23, time: 395 } };
    expect(keyboardScrollEnded(scroll, { frame: 23, time: 410 }, "chromium")).toBe(false);
    expect(keyboardScrollEnded(scroll, { frame: 24, time: 399 }, "chromium")).toBe(false);
    expect(keyboardScrollEnded(scroll, { frame: 24, time: 410 }, "chromium")).toBe(true);
  });

  it("allows a longer native Firefox animation while movement continues", () => {
    const scroll = { ...arrowDown, lastMovement: { frame: 54, time: 900 } };
    expect(keyboardScrollEnded(scroll, { frame: 55, time: 916 }, "firefox")).toBe(false);
    expect(keyboardScrollEnded(scroll, { frame: 60, time: 1000 }, "firefox")).toBe(true);
  });

  it("bounds a WebKit claim after keyup and allows continued movement while held", () => {
    const held = { ...arrowDown, lastMovement: { frame: 36, time: 600 } };
    expect(keyboardScrollEnded(held, { frame: 37, time: 616 }, "webkit")).toBe(false);
    expect(keyboardScrollEnded(held, { frame: 42, time: 700 }, "webkit")).toBe(true);

    const released = {
      ...held,
      released: { frame: 36, time: 600 },
      lastMovement: { frame: 59, time: 983 },
    };
    expect(keyboardScrollEnded(released, { frame: 59, time: 999 }, "webkit")).toBe(false);
    expect(keyboardScrollEnded(released, { frame: 60, time: 1000 }, "webkit")).toBe(true);
  });
});
