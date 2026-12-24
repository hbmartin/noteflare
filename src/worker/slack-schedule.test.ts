import { describe, expect, it } from "vitest";
import { nextMorning } from "./slack-schedule";

const at = (iso: string) => Date.parse(iso);

describe("snooze times", () => {
  it("uses 9:00 in the member's own zone, on their own next day", () => {
    // It is still Thursday in Los Angeles.
    const now = at("2026-12-25T05:00:00Z");
    expect(nextMorning(now, "tomorrow", "America/Los_Angeles")).toBe(at("2026-12-25T17:00:00Z"));
    expect(nextMorning(now, "tomorrow", "Asia/Tokyo")).toBe(at("2026-12-26T00:00:00Z"));
    expect(nextMorning(now, "tomorrow", "not/a-zone")).toBe(at("2026-12-26T09:00:00Z"));
  });

  it.each([
    ["Sunday", "2026-12-27T12:00:00Z", "2026-12-28T09:00:00Z"],
    ["Monday", "2026-12-28T08:00:00Z", "2027-01-04T09:00:00Z"],
    ["Saturday", "2027-01-02T12:00:00Z", "2027-01-04T09:00:00Z"],
  ])("means the coming Monday when asked on a %s", (_day, now, monday) => {
    expect(nextMorning(at(now), "monday", "UTC")).toBe(at(monday));
  });

  it("keeps 9:00 across a daylight saving change", () => {
    expect(nextMorning(at("2027-03-13T20:00:00Z"), "tomorrow", "America/Los_Angeles")).toBe(at("2027-03-14T16:00:00Z"));
  });
});
