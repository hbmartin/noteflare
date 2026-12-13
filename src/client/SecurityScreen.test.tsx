// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecurityScreen } from "./SecurityScreen";
import { ApiClientError, api, authClient } from "./api";
import type { SecurityStatus } from "../shared/security";

vi.mock("./PublicChallenge", () => ({
  usePublicChallenge: () => ({
    token: "",
    ready: true,
    access: { available: false, required: false },
    reset: () => {},
    element: null,
  }),
}));

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  api: vi.fn(),
  authClient: {
    signOut: vi.fn(),
    signIn: { passkey: vi.fn(), social: vi.fn() },
    passkey: { addPasskey: vi.fn() },
    twoFactor: { verifyTotp: vi.fn() },
  },
}));
const status: SecurityStatus = {
  state: "enrollment_required",
  totp: false,
  passkeys: 0,
  codesSaved: false,
  fresh: false,
};
beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("account protection screens", () => {
  it("offers both enrollment methods and leaves browser trust unchecked", async () => {
    vi.mocked(api).mockResolvedValue(status);
    render(<SecurityScreen initialStatus={status} />);
    expect(screen.getByRole("button", { name: "Create a passkey" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Set up authenticator app" })).toBeVisible();
    expect(screen.queryByLabelText("Account password")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Trust this browser for 30 days")).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    expect(screen.getByLabelText("Account password")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Create a passkey" })).not.toBeInTheDocument();
    await act(async () => {});
    expect(api).not.toHaveBeenCalled();
  });

  it("keeps enrollment open when passkey creation is cancelled", async () => {
    vi.mocked(api).mockResolvedValue(status);
    vi.mocked(authClient.passkey.addPasskey).mockResolvedValue({
      data: null,
      error: { message: "Passkey cancelled", status: 400, statusText: "Bad Request" },
    });
    const complete = vi.fn();
    render(<SecurityScreen initialStatus={status} onComplete={complete} />);
    fireEvent.click(screen.getByRole("button", { name: "Create a passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Passkey cancelled");
    expect(complete).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Set up authenticator app" })).toBeEnabled();
  });

  it("uses a fresh Slack primary proof without asking a password for TOTP setup", async () => {
    const slackStatus = {
      ...status,
      slackPrimary: { available: true, expiresAt: Date.now() + 60_000 },
    };
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/api/security/setup-totp" ? { totpURI: "otpauth://totp/NoteFlare?secret=SLACKPRIMARY" } : slackStatus,
    );
    render(<SecurityScreen initialStatus={slackStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    expect(screen.queryByLabelText("Account password")).not.toBeInTheDocument();
    expect(screen.getByText(/recent Slack sign-in confirms the primary factor/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue to authenticator setup" }));
    await screen.findByLabelText("Setup key");
    expect(api).toHaveBeenCalledWith("/api/security/setup-totp", { method: "POST", body: "{}" });
  });

  it("restores the password field and offers Slack sign-in when primary proof expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const slackStatus: SecurityStatus = {
      ...status,
      slackPrimary: { available: true, expiresAt: Date.now() + 1_000 },
      serverNow: Date.now(),
    };
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/api/security/status" ? status : { totpURI: "otpauth://totp/NoteFlare?secret=AFTEREXPIRY" },
    );
    vi.mocked(authClient.signIn.social).mockResolvedValue({ data: null, error: null } as never);
    render(<SecurityScreen initialStatus={slackStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    await act(async () => {});
    expect(screen.queryByLabelText("Account password")).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_001);
    });
    const password = screen.getByLabelText("Account password");
    fireEvent.click(screen.getByRole("button", { name: "Sign in with Slack again" }));
    await act(async () => {});
    expect(authClient.signIn.social).toHaveBeenCalledWith({
      provider: "slack",
      callbackURL: "/",
      errorCallbackURL: "/?slackAuth=callback",
    });
    fireEvent.change(password, { target: { value: "password123" } });
    fireEvent.submit(password.closest("form")!);
    await act(async () => {});
    expect(api).toHaveBeenCalledWith("/api/security/setup-totp", {
      method: "POST",
      body: JSON.stringify({ password: "password123" }),
    });
  });

  it("restores the password fallback when proof refresh fails after expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const slackStatus: SecurityStatus = {
      ...status,
      slackPrimary: { available: true, expiresAt: Date.now() + 1_000 },
      serverNow: Date.now(),
    };
    vi.mocked(api).mockRejectedValue(new Error("Refresh unavailable"));
    render(<SecurityScreen initialStatus={slackStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_001);
    });
    expect(screen.getByLabelText("Account password")).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign in with Slack again" })).toBeVisible();
  });

  it("refreshes the primary factor options after the server rejects expired proof", async () => {
    const slackStatus: SecurityStatus = {
      ...status,
      slackPrimary: { available: true, expiresAt: Date.now() + 60_000 },
    };
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/setup-totp") {
        throw new ApiClientError(403, "SECURITY_REQUIRED", "Enter your password or sign in with Slack again.");
      }
      return status;
    });
    render(<SecurityScreen initialStatus={slackStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to authenticator setup" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter your password");
    expect(screen.getByLabelText("Account password")).toBeVisible();
    expect(api).toHaveBeenCalledWith("/api/security/status");
  });
  it("keeps a valid Slack proof visible when an unrelated security request is rejected", async () => {
    const slackStatus: SecurityStatus = {
      ...status,
      slackPrimary: { available: true, expiresAt: Date.now() + 60_000 },
      serverNow: Date.now(),
    };
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/setup-totp")
        throw new ApiClientError(403, "SECURITY_REQUIRED", "Verification required.");
      return slackStatus;
    });
    render(<SecurityScreen initialStatus={slackStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to authenticator setup" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Verification required");
    expect(screen.queryByLabelText("Account password")).not.toBeInTheDocument();
  });
  it("refreshes proof using server time when the browser clock is ahead", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const serverNow = new Date("2029-12-31T23:00:00Z").getTime();
    const slackStatus: SecurityStatus = {
      ...status,
      slackPrimary: { available: true, expiresAt: serverNow + 1_000 },
      serverNow,
    };
    vi.mocked(api).mockResolvedValue(status);
    render(<SecurityScreen initialStatus={slackStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_001);
    });
    expect(api).toHaveBeenCalledWith("/api/security/status");
    expect(screen.getByLabelText("Account password")).toBeVisible();
  });

  it("requires acknowledgment of the displayed recovery-code batch", async () => {
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/api/security/recovery-codes"
        ? { codes: ["recovery-code"], receipt: "batch-id" }
        : { ...status, passkeys: 1, fresh: true },
    );
    render(<SecurityScreen initialStatus={{ ...status, passkeys: 1, fresh: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate recovery codes to finish setup" }));
    const acknowledgment = await screen.findByLabelText("I saved my recovery codes");
    expect(screen.getByRole("heading", { name: "Save your recovery codes" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Verify with passkey" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use a recovery code or operator reset" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeDisabled();
    fireEvent.click(acknowledgment);
    expect(screen.getByRole("button", { name: "Finish setup" })).toBeEnabled();
  });
});

describe("re-verification for protected actions", () => {
  const ready: SecurityStatus = { state: "ready", totp: true, passkeys: 1, codesSaved: true, fresh: true };
  const methods = { passkeys: [], browsers: [] };

  it.each([
    [true, "Remove authenticator app", "/api/security/remove-factor"],
    [false, "Link current Access identity", "/api/auth/access/link"],
  ] as const)("lets the user verify and explicitly retry %s %s", async (settings, actionLabel, actionPath) => {
    const initial = settings ? ready : { ...ready, accessIdentity: { available: true, required: true, linked: false } };
    let current = { ...initial, fresh: false };
    const action = vi.fn(async () => {
      if (!current.fresh) throw new ApiClientError(403, "SECURITY_REQUIRED", "Verify again to continue.");
      return { success: true };
    });
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === actionPath) return action();
      return path === "/api/security/methods" ? methods : current;
    });
    vi.mocked(authClient.signIn.passkey).mockImplementation(async () => {
      current = initial;
      return { data: null, error: null } as never;
    });

    render(<SecurityScreen initialStatus={initial} settings={settings} />);
    expect(screen.getByRole("button", { name: "Verify again", expanded: false })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: actionLabel }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Verify again to continue.");
    expect(screen.getByRole("button", { name: actionLabel })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Verify with passkey" }));
    await waitFor(() => expect(screen.getByRole("button", { name: actionLabel })).toBeEnabled());
    expect(action).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: actionLabel }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
  });

  it("refreshes proof after an untyped Add Passkey error in Settings", async () => {
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/api/security/methods" ? methods : { ...ready, fresh: false },
    );
    vi.mocked(authClient.passkey.addPasskey).mockResolvedValue({
      data: null,
      error: { message: "Verify again before adding a passkey.", status: 403, statusText: "Forbidden" },
    });
    render(<SecurityScreen initialStatus={ready} settings />);
    fireEvent.click(screen.getByRole("button", { name: "Add passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Verify again before adding a passkey.");
    expect(screen.getByRole("button", { name: "Add passkey" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Verify with passkey" })).toBeVisible();
  });

  it("keeps manual verification available when the status refresh fails", async () => {
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/methods") return methods;
      if (path === "/api/security/recovery-codes")
        throw new ApiClientError(403, "SECURITY_REQUIRED", "Verify again to replace your recovery codes.");
      throw new Error("Status unavailable");
    });
    render(<SecurityScreen initialStatus={ready} settings />);
    fireEvent.click(screen.getByRole("button", { name: "Replace recovery codes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Verify again to replace your recovery codes.");
    const toggle = screen.getByRole("button", { name: "Verify again", expanded: false });
    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toHaveFocus();
    expect(screen.getByRole("button", { name: "Verify with passkey" })).toBeVisible();
  });

  it("returns from authenticator replacement to verification when proof expires", async () => {
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/methods") return methods;
      if (path === "/api/security/setup-totp") return { totpURI: "otpauth://totp/NoteFlare?secret=REPLACEMENT" };
      if (path === "/api/security/confirm-totp")
        throw new ApiClientError(403, "SECURITY_REQUIRED", "Verify again to change security settings.");
      return { ...ready, fresh: false };
    });
    render(<SecurityScreen initialStatus={ready} settings />);
    fireEvent.click(screen.getByRole("button", { name: "Add or replace an authenticator" }));
    const password = screen.getByLabelText("Account password");
    fireEvent.change(password, { target: { value: "password123" } });
    fireEvent.submit(password.closest("form")!);
    expect(await screen.findByLabelText("Setup key")).toBeVisible();
    const code = screen.getByLabelText("Authenticator code");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.submit(code.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Verify again to change security settings.");
    expect(screen.queryByLabelText("Setup key")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add or replace an authenticator" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Verify with passkey" })).toBeVisible();
  });
});

describe("protection recovery flows", () => {
  it.each([
    ["Resume recovery", { recoveryCanResume: true }],
    ["Recovery is open on another device", { recoveryKeyPendingElsewhere: true }],
    ["Recover your account", {}],
  ] as const)("offers existing-factor verification from %s", (heading, state) => {
    render(
      <SecurityScreen initialStatus={{ ...status, ...state, state: "recovery_required", totp: true, passkeys: 1 }} />,
    );
    expect(screen.getByRole("heading", { name: heading })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Verify with passkey" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Verify with an existing factor", expanded: false }));
    expect(screen.getByRole("button", { name: "Verify with passkey" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Use an authenticator code" }));
    expect(screen.getByLabelText("Authenticator code")).toBeVisible();
  });

  it("offers only the eligible factor when this session needs to acknowledge a recovery key", () => {
    render(
      <SecurityScreen
        initialStatus={{
          ...status,
          state: "recovery_required",
          recoveryCanResume: true,
          recoveryKeyAcknowledgmentRequired: true,
          totp: true,
          passkeys: 1,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Verify with an existing factor" }));
    expect(screen.getByRole("button", { name: "Verify with passkey" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Use an authenticator code" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Authenticator code")).not.toBeInTheDocument();
  });

  it("issues and acknowledges replacement codes after verifying an existing factor", async () => {
    const recovery: SecurityStatus = {
      ...status,
      state: "recovery_required",
      recoveryKeyPendingElsewhere: true,
      totp: true,
    };
    let current = recovery;
    vi.mocked(authClient.twoFactor.verifyTotp).mockImplementation(async () => {
      current = { ...status, totp: true, fresh: true };
      return { data: null, error: null } as never;
    });
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/recovery-codes") return { codes: ["replacement-code"], receipt: "new-batch" };
      if (path === "/api/security/acknowledge-codes") current = { ...current, state: "ready", codesSaved: true };
      return current;
    });
    const complete = vi.fn();
    render(<SecurityScreen initialStatus={recovery} onComplete={complete} />);
    fireEvent.click(screen.getByRole("button", { name: "Verify with an existing factor" }));
    const code = screen.getByLabelText("Authenticator code");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.submit(code.closest("form")!);
    expect(await screen.findByText("replacement-code")).toBeVisible();
    expect(complete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("I saved my recovery codes"));
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  });

  it("reports resume-key clipboard failure and confirms a later successful copy", async () => {
    const recovery: SecurityStatus = { ...status, state: "challenge_required", passkeys: 1 };
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/api/security/recover" ? { success: true, resumeKey: "save-this-key" } : recovery,
    );
    const writeText = vi.fn().mockRejectedValueOnce(new Error("Clipboard unavailable")).mockResolvedValue(undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(<SecurityScreen initialStatus={recovery} />);
      fireEvent.click(screen.getByRole("button", { name: "Use a recovery code or operator reset" }));
      const code = screen.getByLabelText("Recovery code");
      const form = code.closest("form")!;
      fireEvent.change(form.querySelector('input[name="password"]')!, { target: { value: "password123" } });
      fireEvent.change(code, { target: { value: "valid-code" } });
      fireEvent.submit(form);
      const copy = await screen.findByRole("button", { name: "Copy resume key" });
      expect(screen.queryByRole("button", { name: "Verify with passkey" })).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Save your recovery resume key" })).toHaveFocus();
      fireEvent.click(copy);
      expect(await screen.findByRole("alert")).toHaveTextContent("Clipboard unavailable");
      expect(screen.queryByText("Recovery resume key copied.")).not.toBeInTheDocument();
      fireEvent.click(copy);
      expect(await screen.findByText("Recovery resume key copied.")).toBeVisible();
      expect(writeText).toHaveBeenCalledWith("save-this-key");
    } finally {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
  it("requests a password after Slack proof expires on the recovery form", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const recovery: SecurityStatus = {
      ...status,
      state: "recovery_required",
      recoveryCanResume: true,
      slackPrimary: { available: true, expiresAt: Date.now() + 1_000 },
      serverNow: Date.now(),
    };
    vi.mocked(api).mockImplementation(async (path) =>
      path === "/api/security/status"
        ? { ...recovery, slackPrimary: undefined }
        : { success: true, resumeKey: "rotated-key" },
    );
    render(<SecurityScreen initialStatus={recovery} />);
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_001);
    });
    const password = screen.getByLabelText("Password to resume recovery");
    fireEvent.change(password, { target: { value: "password123" } });
    fireEvent.submit(password.closest("form")!);
    await act(async () => {});
    expect(api).toHaveBeenCalledWith("/api/security/resume-recovery", {
      method: "POST",
      body: JSON.stringify({ password: "password123" }),
    });
  });
  it("allows re-verification while codes are displayed without replacing the batch", async () => {
    let acknowledged = false;
    let fresh = true;
    const complete = vi.fn();
    const enrolled = { ...status, totp: true, fresh: true };
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/recovery-codes") return { codes: ["keep-this-code"], receipt: "same-batch" };
      if (path === "/api/security/acknowledge-codes") {
        if (!fresh) throw new ApiClientError(403, "SECURITY_REQUIRED", "Verify again to continue.");
        acknowledged = true;
        return { success: true };
      }
      return { ...enrolled, fresh, codesSaved: acknowledged };
    });
    vi.mocked(authClient.twoFactor.verifyTotp).mockImplementation(async () => {
      fresh = true;
      return { data: { token: "token", user: {} }, error: null } as Awaited<
        ReturnType<typeof authClient.twoFactor.verifyTotp>
      >;
    });
    render(<SecurityScreen initialStatus={enrolled} onComplete={complete} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate recovery codes to finish setup" }));
    fireEvent.click(await screen.findByLabelText("I saved my recovery codes"));
    expect(screen.queryByLabelText("Authenticator code")).not.toBeInTheDocument();
    fresh = false;
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Verify again");
    expect(screen.getByRole("heading", { name: "Verify to finish saving your recovery codes" })).toBeVisible();
    expect(screen.queryByText("keep-this-code")).not.toBeInTheDocument();
    const input = screen.getByLabelText("Authenticator code");
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.submit(input.closest("form")!);
    await screen.findByText("Account protection verified.");
    expect(screen.getByLabelText("I saved my recovery codes")).toBeChecked();
    expect(screen.getByText("keep-this-code")).toBeVisible();
    expect(vi.mocked(api).mock.calls.filter(([path]) => path === "/api/security/recovery-codes")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(api).toHaveBeenCalledWith("/api/security/acknowledge-codes", {
      method: "POST",
      body: JSON.stringify({ receipt: "same-batch" }),
    });
  });

  it("offers a new batch after the server confirms the displayed codes expired", async () => {
    const enrolled = { ...status, passkeys: 1, fresh: true };
    let generated = 0;
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/recovery-codes") {
        generated++;
        return { codes: [generated === 1 ? "old-batch-code" : "new-batch-code"], receipt: String(generated) };
      }
      if (path === "/api/security/acknowledge-codes") {
        throw new ApiClientError(
          403,
          "SECURITY_REQUIRED",
          "Those recovery codes were replaced or expired. Generate a new set.",
        );
      }
      return enrolled;
    });
    render(<SecurityScreen initialStatus={enrolled} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate recovery codes to finish setup" }));
    fireEvent.click(await screen.findByLabelText("I saved my recovery codes"));
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("replaced or expired");
    expect(screen.queryByText("old-batch-code")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Generate new codes" }));
    expect(await screen.findByText("new-batch-code")).toBeVisible();
    expect(screen.getByLabelText("I saved my recovery codes")).not.toBeChecked();
  });

  it("offers password-protected resumption only when the server allows it", async () => {
    const recovery = {
      ...status,
      state: "recovery_required" as const,
      recoveryCanResume: true,
      recoveryEnrollmentAllowed: true,
    };
    let current = recovery;
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/setup-totp") return { totpURI: "otpauth://totp/NoteFlare?secret=EXPIRED" };
      if (path === "/api/security/resume-recovery") return { success: true, resumeKey: "rotated-key" };
      if (path === "/api/security/acknowledge-resume-key") current = recovery;
      return current;
    });
    render(<SecurityScreen initialStatus={recovery} />);
    expect(screen.queryByRole("button", { name: "Resume recovery" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    const setup = screen.getByLabelText("Account password");
    fireEvent.change(setup, { target: { value: "password123" } });
    fireEvent.submit(setup.closest("form")!);
    await screen.findByLabelText("Setup key");
    current = { ...recovery, recoveryEnrollmentAllowed: false };
    fireEvent(window, new Event("focus"));
    const input = await screen.findByLabelText("Password to resume recovery");
    fireEvent.change(input, { target: { value: "password123" } });
    fireEvent.submit(input.closest("form")!);
    await screen.findByText("Recovery resumed. Save your new one-time resume key before continuing.");
    expect(screen.getByText("rotated-key")).toBeVisible();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.click(screen.getByLabelText("I saved my recovery resume key"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByLabelText("Setup key")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Set up authenticator app" })).toBeVisible();
    expect(api).toHaveBeenCalledWith("/api/security/acknowledge-resume-key", {
      method: "POST",
      body: JSON.stringify({ resumeKey: "rotated-key" }),
    });
    expect(api).toHaveBeenCalledWith("/api/security/resume-recovery", {
      method: "POST",
      body: JSON.stringify({ password: "password123" }),
    });
  });

  it("returns to recovery when a displayed handoff key has expired or been superseded", async () => {
    const recovery = { ...status, state: "recovery_required" as const, recoveryCanResume: true };
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/resume-recovery") return { success: true, resumeKey: "stale-key" };
      if (path === "/api/security/acknowledge-resume-key")
        throw new ApiClientError(403, "recovery_key_expired", "Recovery key expired.");
      return recovery;
    });
    render(<SecurityScreen initialStatus={recovery} />);
    fireEvent.change(screen.getByLabelText("Password to resume recovery"), { target: { value: "password123" } });
    fireEvent.submit(screen.getByLabelText("Password to resume recovery").closest("form")!);
    await screen.findByText("stale-key");
    fireEvent.click(screen.getByLabelText("I saved my recovery resume key"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Recovery key expired.");
    expect(screen.queryByText("stale-key")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Password to resume recovery")).toBeVisible();
  });
  it("hides enrollment until recovery proof is eligible", () => {
    const recovery: SecurityStatus = {
      ...status,
      state: "recovery_required",
      recoveryCanResume: true,
      recoveryEnrollmentAllowed: false,
    };
    render(<SecurityScreen initialStatus={recovery} />);
    expect(screen.queryByRole("button", { name: "Create a passkey" })).not.toBeInTheDocument();
    expect(screen.getByText(/Resume recovery with fresh proof and save your recovery resume key/)).toBeVisible();
  });
  it("shows the recovery-code path when the resume window is closed", () => {
    render(
      <SecurityScreen
        initialStatus={{
          ...status,
          state: "recovery_required",
          recoveryCanResume: false,
          recoveryEnrollmentAllowed: false,
          recoveryKeyAcknowledgmentRequired: false,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Resume recovery" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Resume recovery with fresh proof/)).not.toBeInTheDocument();
    expect(screen.getByText(/Use a recovery code or operator reset token/)).toBeVisible();
  });
  it("asks another session to wait for a pending recovery key", () => {
    render(
      <SecurityScreen
        initialStatus={{
          ...status,
          state: "recovery_required",
          recoveryCanResume: false,
          recoveryEnrollmentAllowed: false,
          recoveryKeyPendingElsewhere: true,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Resume recovery" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Recovery is open on another device" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh status" })).toBeVisible();
    expect(screen.queryByText(/Use a recovery code or operator reset token/)).not.toBeInTheDocument();
  });
  it("refreshes a pending recovery key after another session acknowledges it", async () => {
    const waiting: SecurityStatus = {
      ...status,
      state: "recovery_required",
      recoveryCanResume: false,
      recoveryEnrollmentAllowed: false,
      recoveryKeyPendingElsewhere: true,
    };
    vi.mocked(api).mockResolvedValue({
      ...waiting,
      recoveryKeyPendingElsewhere: false,
      recoveryEnrollmentAllowed: true,
    });
    render(<SecurityScreen initialStatus={waiting} />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByRole("button", { name: "Create a passkey" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Refresh status" })).not.toBeInTheDocument();
    expect(api).toHaveBeenCalledWith("/api/security/status");
  });
  it("keeps the recovery refresh available after a status error", async () => {
    const waiting: SecurityStatus = {
      ...status,
      state: "recovery_required",
      recoveryKeyPendingElsewhere: true,
      recoveryEnrollmentAllowed: false,
    };
    vi.mocked(api).mockRejectedValue(new Error("Status unavailable"));
    render(<SecurityScreen initialStatus={waiting} />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Status unavailable");
    expect(screen.getByRole("button", { name: "Refresh status" })).toBeEnabled();
  });
  it("clears a dead resume key when its replacement session is revoked", async () => {
    const recovery = { ...status, state: "recovery_required" as const, recoveryCanResume: true };
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/security/resume-recovery") return { success: true, resumeKey: "dead-key" };
      if (path === "/api/security/acknowledge-resume-key")
        throw new ApiClientError(401, "UNAUTHORIZED", "Sign in again.");
      return recovery;
    });
    render(<SecurityScreen initialStatus={recovery} />);
    fireEvent.change(screen.getByLabelText("Password to resume recovery"), { target: { value: "password123" } });
    fireEvent.submit(screen.getByLabelText("Password to resume recovery").closest("form")!);
    await screen.findByText("dead-key");
    fireEvent.click(screen.getByLabelText("I saved my recovery resume key"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again.");
    expect(screen.queryByText("dead-key")).not.toBeInTheDocument();
  });

  it("uses the shared API fallback for non-JSON failures", async () => {
    const original = await vi.importActual<typeof import("./api")>("./api");
    vi.mocked(api).mockImplementation(original.api);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Bad gateway", { status: 502 })));
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<SecurityScreen initialStatus={status} />);
    fireEvent.click(screen.getByRole("button", { name: "Set up authenticator app" }));
    const input = screen.getByLabelText("Account password");
    fireEvent.change(input, { target: { value: "password123" } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Request failed (502).");
  });
});
