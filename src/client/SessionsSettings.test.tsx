// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiClientError } from "./api";
import { SessionsSettings, type SessionSummary } from "./SessionsSettings";
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), api: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const session = (id: string, values: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  current: false,
  device: "Firefox on Linux",
  network: "203.0.113.0/24",
  signedInAt: Date.UTC(2026, 11, 1, 10),
  lastActiveAt: Date.UTC(2026, 11, 12, 10),
  ...values,
});

it("lists this device first and signs out one or all of the other sessions", async () => {
  let sessions = [
    session("here", { current: true, device: "Safari on macOS", network: null }),
    session("laptop"),
    session("phone", { device: "Chrome on Android" }),
  ];
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/sessions") return { sessions };
    if (path === "/api/sessions/laptop" && init?.method === "DELETE") {
      sessions = sessions.filter((item) => item.id !== "laptop");
      return { count: 1 };
    }
    if (path === "/api/sessions/sign-out-others" && init?.method === "POST") {
      sessions = sessions.filter((item) => item.current);
      return { count: 1 };
    }
    throw new Error(path);
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  await act(async () => {
    render(<SessionsSettings />);
  });
  const rows = screen.getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("Safari on macOSThis device"),
    expect.stringContaining("Network 203.0.113.0/24"),
    expect.stringContaining("Chrome on Android"),
  ]);
  expect(within(rows[0]!).queryByRole("button")).toBeNull();

  await act(async () => {
    fireEvent.click(within(rows[1]!).getByRole("button", { name: /^Sign out Firefox on Linux/ }));
  });
  expect(screen.getByText("Signed out Firefox on Linux.")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Sign out all other sessions" }));
  });
  expect(screen.getByText("Signed out 1 other session.")).toBeInTheDocument();
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Sign out all other sessions" })).toBeNull();
});

it("reports a failed sign-out and keeps the list", async () => {
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === "/api/sessions") return { sessions: [session("here", { current: true }), session("laptop")] };
    if (init?.method === "DELETE")
      throw new ApiClientError(404, "session_not_found", "That session has already ended.");
    throw new Error(path);
  });
  await act(async () => {
    render(<SessionsSettings />);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^Sign out Firefox on Linux/ }));
  });
  expect(screen.getByRole("alert")).toHaveTextContent("That session has already ended.");
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
});
