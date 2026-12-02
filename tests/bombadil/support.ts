import { extract, getFingerprint, type ActionTemplate } from "@antithesishq/bombadil/browser";

export function clickTargets(selector: string, labels: string[]) {
  return extract(({ document }) =>
    Array.from(document.querySelectorAll(selector)).flatMap((element) => {
      if (element.matches(":disabled") || !labels.includes(element.textContent?.trim() ?? "")) return [];
      const { left, top, width, height } = element.getBoundingClientRect();
      const point = { x: left + width / 2, y: top + height / 2 };
      const target = document.elementFromPoint(point.x, point.y);
      return width && height && element.contains(target) ? [{ fingerprint: getFingerprint(element), point }] : [];
    }),
  );
}

export function clicks(targets: ReturnType<typeof clickTargets>): ActionTemplate[] {
  return targets.current.map((target) => ({ Click: target }));
}

export function changeInput(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

export async function waitFor(label: string, condition: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}
