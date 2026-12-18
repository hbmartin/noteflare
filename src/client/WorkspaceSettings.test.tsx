// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientMemberContext } from "../shared/types";
import { api, ApiClientError } from "./api";
import { useRealtimeAccessCoordinator } from "./RealtimeAccessCoordinator";
import { WorkspaceSettings } from "./WorkspaceSettings";
import { setRealtimeAccessAccount, acceptRealtimeAccessStatus, realtimeAccessAccount } from "./realtime-access-status";
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), api: vi.fn() }));
vi.mock("./SecurityScreen", () => ({ SecurityScreen: () => null }));
vi.mock("./SessionsSettings", () => ({ SessionsSettings: () => null }));
vi.mock("./SlackSettings", () => ({ SlackSettings: () => null }));
vi.mock("./OAuthConnectionsSettings", () => ({ OAuthConnectionsSettings: () => null }));
vi.mock("./WritingSettings", () => ({ WritingSettings: () => null }));
vi.mock("./IntegrationsSettings", () => ({ IntegrationsSettings: () => null }));
vi.mock("./ThemeControl", () => ({ ThemeControl: () => null }));
vi.mock("./PlatformSettings", () => ({ PlatformSettings: () => null }));
vi.mock("./EncryptionKeysSettings", () => ({ EncryptionKeysSettings: () => null }));
vi.mock("./PublicationSettings", () => ({ PublicationSettings: () => null }));
beforeEach(() => {
  vi.useFakeTimers();
  setRealtimeAccessAccount("settings-regression");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setRealtimeAccessAccount("");
});
it("names the generated invitation link for assistive technology", async () => {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/api/members") return { members: [] };
    if (path.endsWith("/status")) return { revision: 1, completedRevision: 1, complete: true };
    if (path === "/api/invites") return { invite: { token: "generated-token" } };
    throw new Error(path);
  });
  await act(async () => {
    render(
      <CoordinatedSettings
        member={{ role: "owner", user: { id: "owner", name: "Owner" } } as ClientMemberContext}
        spaces={[]}
        pages={[]}
      />,
    );
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Invite editor" }));
  });
  expect(screen.getByRole("textbox", { name: "Invite link" })).toHaveValue(
    `${location.origin}/?invite=generated-token`,
  );
  expect(screen.getByRole("textbox", { name: "Invite link" })).toHaveAttribute("readonly");
});
it("shows committed membership while fencing retries never resubmit the mutation", async () => {
  let role = "editor",
    pending = false,
    reconciles = 0,
    changes = 0;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/members")
      return {
        members: [
          { id: "owner", name: "Owner", email: "owner@test", role: "owner" },
          { id: "teammate", name: "Teammate", email: "team@test", role },
        ],
      };
    if (path === "/api/members/teammate" && init?.method === "PATCH") {
      role = "viewer";
      pending = true;
      changes++;
      acceptRealtimeAccessStatus({ revision: 1, completedRevision: 0, complete: false }, realtimeAccessAccount());
      return { ok: true };
    }
    if (path.endsWith("/reconcile")) {
      reconciles++;
      pending = false;
      return { revision: 1, completedRevision: 1, complete: true };
    }
    if (path.endsWith("/status")) return { revision: pending ? 1 : 0, completedRevision: 0, complete: !pending };
    throw new Error(path);
  });
  await act(async () => {
    render(
      <CoordinatedSettings
        member={{ role: "owner", user: { id: "owner", name: "Owner" } } as ClientMemberContext}
        spaces={[]}
        pages={[]}
      />,
    );
  });
  fireEvent.change(screen.getByLabelText("Workspace role for Teammate"), { target: { value: "viewer" } });
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByLabelText("Workspace role for Teammate")).toHaveValue("viewer");
  expect(screen.getByText(/Saved; live access refresh pending/)).toBeVisible();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(reconciles).toBe(1);
  expect(changes).toBe(1);
  expect(screen.queryByText(/Saved; live access refresh pending/)).toBeNull();
});

function CoordinatedSettings(props: Parameters<typeof WorkspaceSettings>[0]) {
  useRealtimeAccessCoordinator(props.member.role === "owner");
  return <WorkspaceSettings {...props} />;
}
it.each(["editor", "viewer"])("hides owner-only pending controls from %s", async (role) => {
  acceptRealtimeAccessStatus({ revision: 1, completedRevision: 0, complete: false }, realtimeAccessAccount());
  vi.mocked(api).mockReset().mockResolvedValue({ members: [] });
  await act(async () =>
    render(
      <CoordinatedSettings
        member={{ role, user: { id: "member", name: "Member" } } as ClientMemberContext}
        spaces={[]}
        pages={[]}
      />,
    ),
  );
  expect(screen.queryByText(/live access refresh pending/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry live access refresh" })).toBeNull();
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes("/api/security/realtime"))).toBe(false);
});
it("lets an owner sign a teammate out after verifying a factor", async () => {
  let verified = false;
  const signOuts: string[] = [];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/members")
      return {
        members: [
          { id: "owner", name: "Owner", email: "owner@test", role: "owner" },
          { id: "teammate", name: "Teammate", email: "team@test", role: "editor" },
        ],
      };
    if (path.endsWith("/status")) return { revision: 1, completedRevision: 1, complete: true };
    if (init?.method === "POST" && (path === "/api/members/teammate/sign-out" || path.endsWith("/sign-out-everyone"))) {
      if (!verified)
        throw new ApiClientError(403, "verification_required", "Verify an authenticator code or passkey again.");
      signOuts.push(path);
      // Rooms were not all told yet when everyone is signed out.
      if (path.endsWith("everyone")) init.onResponseHeaders?.(new Headers({ "X-Notes-Realtime-Status": "pending" }));
      return { count: path.endsWith("everyone") ? 3 : 2 };
    }
    throw new Error(path);
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  await act(async () => {
    render(
      <CoordinatedSettings
        member={{ role: "owner", user: { id: "owner", name: "Owner" } } as ClientMemberContext}
        spaces={[]}
        pages={[]}
      />,
    );
  });
  expect(screen.queryByRole("button", { name: "Sign out Owner everywhere" })).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Sign out Teammate everywhere" }));
  });
  expect(screen.getByRole("alert")).toHaveTextContent("Verify an authenticator code or passkey again.");
  expect(screen.getByRole("link", { name: "Verify in Security" })).toHaveAttribute("href", "#settings-security");

  verified = true;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Sign out Teammate everywhere" }));
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Signed Teammate out of 2 sessions.")).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Sign out everyone else" }));
  });
  expect(
    screen.getByText(/^Signed out 3 sessions\. Some pages already open there may stay connected/),
  ).toBeInTheDocument();
  expect(signOuts).toEqual(["/api/members/teammate/sign-out", "/api/members/sign-out-everyone"]);
});

it("does not offer sign-out controls to members who are not owners", async () => {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/api/members")
      return { members: [{ id: "teammate", name: "Teammate", email: "team@test", role: "editor" }] };
    throw new Error(path);
  });
  await act(async () => {
    render(
      <CoordinatedSettings
        member={{ role: "editor", user: { id: "member", name: "Member" } } as ClientMemberContext}
        spaces={[]}
        pages={[]}
      />,
    );
  });
  expect(screen.queryByRole("button", { name: /^Sign out/ })).toBeNull();
});
