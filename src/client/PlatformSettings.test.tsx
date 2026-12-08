// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { api } from "./api";
import { PlatformSettings, auditActionLabel, auditActorLabel, auditDetails } from "./PlatformSettings";

vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), api: vi.fn() }));
vi.mock("./PlatformCosts", () => ({ PlatformCosts: () => null }));

it.each([
  [null, "Not configured"],
  [365, "365"],
] as const)("renders the audit lock period %s without interrupting settings", async (lockDays, label) => {
  vi.mocked(api).mockResolvedValue({
    capabilities: {},
    jobs: [],
    usage: [],
    archive: { pending: 0, oldestAt: null },
    semantic: {
      indexedPages: 0,
      pendingPages: 0,
      buildingPages: 0,
      storedChunks: 0,
      installationStoredChunks: 0,
      oldestPendingAt: null,
      today: { tokens: 0, queries: 0 },
    },
    budgets: { auditArchiveDays: 30, auditArchiveLockDays: lockDays },
  });
  render(<PlatformSettings />);
  expect((await screen.findByText("auditArchiveLockDays")).nextElementSibling).toHaveTextContent(label);
  expect(screen.getByRole("heading", { name: "Search indexing" })).toBeVisible();
});

const status = {
  capabilities: {},
  jobs: [],
  usage: [],
  archive: { pending: 0, oldestAt: null },
  semantic: {
    indexedPages: 0,
    pendingPages: 0,
    buildingPages: 0,
    storedChunks: 0,
    installationStoredChunks: 0,
    oldestPendingAt: null,
    today: { tokens: 0, queries: 0 },
  },
  budgets: { auditArchiveDays: 30, auditArchiveLockDays: null },
};

it("labels security events and filters the audit log to failed attempts", async () => {
  vi.mocked(api).mockImplementation(async (path: string) =>
    path.startsWith("/api/audit")
      ? {
          events: [
            {
              id: "event",
              committedAt: 1,
              actorType: "anonymous",
              actorId: null,
              action: "auth.second_factor",
              targetId: "user-1",
              outcome: "failure",
              metadata: { method: "totp", reason: "locked" },
            },
          ],
          next: null,
        }
      : status,
  );
  render(<PlatformSettings />);
  fireEvent.change(await screen.findByLabelText("Events"), { target: { value: "failures" } });
  fireEvent.click(screen.getByRole("button", { name: "Search audit log" }));
  const row = (await screen.findByText("Second-factor check")).closest("tr")!;
  expect(within(row).getByText("Unknown")).toBeVisible();
  expect(within(row).getByText("Authenticator code · Account temporarily locked")).toBeVisible();
  expect(vi.mocked(api)).toHaveBeenCalledWith("/api/audit?category=security&outcome=failure");
  expect(screen.getByRole("link", { name: "Export this page as CSV" })).toHaveAttribute(
    "href",
    "/api/audit?category=security&outcome=failure&format=csv",
  );
});

it("keeps unknown actions and actors readable", () => {
  expect(auditActionLabel("page.update")).toBe("page.update");
  expect(auditActionLabel("oauth_grant.revoke")).toBe("Connection revoked");
  expect(auditActionLabel("page.lock")).toBe("Page locked");
  expect(auditActorLabel({ actorId: null, actorType: "system" })).toBe("system");
  expect(auditActorLabel({ actorId: "user-1", actorType: "user" })).toBe("user-1");
  expect(auditDetails({ reason: "refresh_reuse", other: "ignored" })).toBe("Reused refresh token");
  expect(auditDetails()).toBe("");
});
