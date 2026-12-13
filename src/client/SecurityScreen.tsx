import { usePublicChallenge } from "./PublicChallenge";
import { withAuthChallenge } from "./public-challenge-token";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import QRCode from "react-qr-code";
import type { SecurityStatus } from "../shared/security";
import { ApiClientError, api, apiErrorMessage, authClient, json } from "./api";

async function securityAction<T = { success: boolean }>(path: string, body: object = {}): Promise<T> {
  return api<T>(`/api/security/${path}`, { method: "POST", body: json(body) });
}

export async function finishPasswordSignIn() {
  // An absent/expired trust cookie is expected and leaves the challenge intact.
  await securityAction("complete-trust").catch(() => undefined);
}

type Methods = {
  passkeys: Array<{ id: string; name: string | null }>;
  browsers: Array<{ id: string; name: string; expires_at: number }>;
};

function SecretConfirmation({
  value,
  copyLabel,
  savedLabel,
  confirmLabel,
  saved,
  onCopy,
  onSaved,
  onConfirm,
}: {
  value: string;
  copyLabel: string;
  savedLabel: string;
  confirmLabel: string;
  saved: boolean;
  onCopy: () => void;
  onSaved: (saved: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <>
      <pre className="recovery-codes">{value}</pre>
      <button type="button" className="auth-text-action" onClick={onCopy}>
        {copyLabel}
      </button>
      <label>
        <input type="checkbox" checked={saved} onChange={(event) => onSaved(event.target.checked)} /> {savedLabel}
      </label>
      <button type="button" className="primary-button" disabled={!saved} onClick={onConfirm}>
        {confirmLabel}
      </button>
    </>
  );
}

const stepTitles = {
  "save-resume-key": "Save your recovery resume key",
  "save-codes": "Save your recovery codes",
  "verify-codes": "Verify to finish saving your recovery codes",
  "expired-codes": "Generate new recovery codes",
  "enroll-factor": "Choose an authenticator app or passkey",
  "enroll-authenticator": "Set up an authenticator app",
  "confirm-authenticator": "Verify your authenticator",
  "resume-recovery": "Resume recovery",
  "wait-for-recovery": "Recovery is open on another device",
  "use-recovery-code": "Recover your account",
  "generate-codes": "Finish setting up account protection",
  verify: "Verify your account",
  "link-access": "Link Cloudflare Access",
  settings: "",
} as const;

export function SecurityScreen({
  initialStatus,
  onComplete,
  settings = false,
}: {
  initialStatus?: SecurityStatus;
  onComplete?: () => Promise<void>;
  settings?: boolean;
}) {
  const challenge = usePublicChallenge("sign_in");
  const [status, setStatus] = useState<SecurityStatus | null>(initialStatus ?? null);
  const [methods, setMethods] = useState<Methods>({ passkeys: [], browsers: [] });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [setupAuthenticator, setSetupAuthenticator] = useState(false);
  const [verifyWithAuthenticator, setVerifyWithAuthenticator] = useState(false);
  const [verificationPanel, setVerificationPanel] = useState<"management" | "recovery" | null>(null);
  const [uri, setUri] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [resumeKey, setResumeKey] = useState("");
  const [resumeKeySaved, setResumeKeySaved] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [saved, setSaved] = useState(false);
  const [codesNeedVerification, setCodesNeedVerification] = useState(false);
  const [codesExpired, setCodesExpired] = useState(false);
  const [trust, setTrust] = useState(false);
  const [recover, setRecover] = useState(false);
  const [reset, setReset] = useState(false);
  const [hadSlackPrimary, setHadSlackPrimary] = useState(initialStatus?.slackPrimary?.available === true);
  const stepHeading = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(async () => {
    const next = await api<SecurityStatus>("/api/security/status");
    setStatus(next);
    if (next.slackPrimary?.available) setHadSlackPrimary(true);
    if (settings && next.state === "ready") setMethods(await api<Methods>("/api/security/methods"));
    return next;
  }, [settings]);
  useEffect(() => {
    let active = true;
    void (initialStatus ? Promise.resolve(initialStatus) : api<SecurityStatus>("/api/security/status"))
      .then(async (loaded) => {
        if (!active) return;
        setStatus(loaded);
        if (loaded.slackPrimary?.available) setHadSlackPrimary(true);
        if (settings && loaded.state === "ready") {
          const currentMethods = await api<Methods>("/api/security/methods");
          if (active) setMethods(currentMethods);
        }
      })
      .catch((cause) => {
        if (active) setError(apiErrorMessage(cause, "Unable to load security settings."));
      });
    return () => {
      active = false;
    };
  }, [settings, initialStatus]);
  useEffect(() => {
    const expiresAt = status?.accessPrimary?.expiresAt ?? status?.slackPrimary?.expiresAt;
    if (!expiresAt || !status?.serverNow) return undefined;
    const timer = window.setTimeout(
      () => {
        setStatus((current) => {
          if (current?.accessPrimary?.expiresAt === expiresAt) {
            const { accessPrimary: _expired, ...available } = current;
            return available;
          }
          if (current?.slackPrimary?.expiresAt === expiresAt) {
            const { slackPrimary: _expired, ...available } = current;
            return available;
          }
          return current;
        });
        void reload().catch((cause) => setError(apiErrorMessage(cause, "Unable to refresh security settings.")));
      },
      Math.max(1000, expiresAt - status.serverNow + 1),
    );
    return () => window.clearTimeout(timer);
  }, [status?.accessPrimary?.expiresAt, status?.slackPrimary?.expiresAt, status?.serverNow, reload]);

  async function refreshAfterVerificationRequired() {
    const next = await reload().catch(() => undefined);
    if (!next || next.fresh) return;
    if (codes.length > 0) setCodesNeedVerification(true);
    if (settings && setupAuthenticator && status?.state === "ready") {
      setSetupAuthenticator(false);
      setUri("");
    }
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (cause) {
      if (cause instanceof ApiClientError && cause.code === "SECURITY_REQUIRED")
        await refreshAfterVerificationRequired();
      setError(cause instanceof Error ? cause.message : "Security request failed.");
    } finally {
      setBusy(false);
    }
  }

  async function generateCodes() {
    const generated = await securityAction<{ codes: string[]; receipt: string }>("recovery-codes");
    setCodes(generated.codes);
    setReceipt(generated.receipt);
    setSaved(false);
    setCodesExpired(false);
    setCodesNeedVerification(false);
  }

  async function acknowledgeCodes() {
    try {
      await securityAction("acknowledge-codes", { receipt });
    } catch (cause) {
      // The server uses the same error code for expired proof and an unavailable batch.
      if (
        cause instanceof ApiClientError &&
        cause.code === "SECURITY_REQUIRED" &&
        cause.message === "Those recovery codes were replaced or expired. Generate a new set."
      ) {
        setCodesExpired(true);
      }
      throw cause;
    }
    setCodes([]);
    setReceipt("");
    setSaved(false);
    await verified(false);
  }

  async function verified(preserveCodes = true) {
    const next = await reload();
    setVerificationPanel(null);
    setRecover(false);
    setSetupAuthenticator(false);
    setUri("");
    if (preserveCodes && codes.length > 0) {
      setCodesNeedVerification(!next.fresh);
      if (next.fresh) setNotice("Account protection verified.");
      return;
    }
    if (!next.codesSaved) {
      await generateCodes();
      return;
    }
    if (trust) await securityAction("trust");
    if (settings) setNotice("Account protection verified.");
    else if (!next.accessIdentity?.required || next.accessIdentity.linked) await onComplete?.();
  }

  async function passkeySignIn() {
    const result = await withAuthChallenge(challenge.token, () => authClient.signIn.passkey());
    challenge.reset();
    if (result.error) throw new Error(result.error.message || "Passkey verification was cancelled or failed.");
    await verified();
  }

  async function addPasskey() {
    try {
      const result = await authClient.passkey.addPasskey({ name: "My passkey" });
      if (result.error)
        throw new Error(
          result.error.message || "Passkey setup was cancelled or is unavailable. Try an authenticator app.",
        );
    } catch (cause) {
      if (settings || status?.state === "recovery_required") await reload().catch(() => undefined);
      throw cause;
    }
    await verified();
  }

  function submit(event: FormEvent<HTMLFormElement>, action: (values: FormData) => Promise<void>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void run(() => action(values));
  }

  const recoveryEnrollment = status?.state === "recovery_required";
  const enrollment = status?.state === "enrollment_required" && !status.totp && !status.passkeys;
  const canEnroll = Boolean(
    (recoveryEnrollment ? status?.recoveryEnrollmentAllowed : enrollment || setupAuthenticator) &&
    !status?.recoveryKeyAcknowledgmentRequired,
  );
  const canResume = recoveryEnrollment && status?.recoveryCanResume && !canEnroll;
  const pendingElsewhere = recoveryEnrollment && status?.recoveryKeyPendingElsewhere;
  const slackPrimary = status?.slackPrimary?.available === true || status?.accessPrimary?.available === true;
  const identityProvider = status?.accessPrimary?.available ? "Cloudflare Access" : "Slack";
  const accessLinkNeeded =
    status?.accessIdentity?.available && !status.accessIdentity.linked && status.state === "ready";

  let step: keyof typeof stepTitles = "verify";
  if (resumeKey) step = "save-resume-key";
  else if (codes.length > 0) {
    if (codesNeedVerification) step = "verify-codes";
    else step = codesExpired ? "expired-codes" : "save-codes";
  } else if (canEnroll) {
    if (uri) step = "confirm-authenticator";
    else step = setupAuthenticator ? "enroll-authenticator" : "enroll-factor";
  } else if (canResume) step = "resume-recovery";
  else if (pendingElsewhere) step = "wait-for-recovery";
  else if (recover || recoveryEnrollment) step = "use-recovery-code";
  else if (status?.fresh && !status.codesSaved) step = "generate-codes";
  else if (settings) step = "settings";
  else if (accessLinkNeeded) step = "link-access";

  const showSettings = step === "settings";
  const canVerifyWithAuthenticator = Boolean(status?.totp && !status.recoveryKeyAcknowledgmentRequired);
  const hasVerificationFactor = Boolean(status?.passkeys) || canVerifyWithAuthenticator;
  const managementVerification = (showSettings || step === "link-access") && hasVerificationFactor;
  const recoveryVerification =
    recoveryEnrollment &&
    hasVerificationFactor &&
    (step === "resume-recovery" || step === "wait-for-recovery" || step === "use-recovery-code");
  let verificationContext: "management" | "recovery" | null = null;
  if (managementVerification) verificationContext = "management";
  else if (recoveryVerification) verificationContext = "recovery";
  const verificationExpanded = verificationContext !== null && verificationPanel === verificationContext;
  const showVerificationToggle = recoveryVerification || (managementVerification && status?.fresh);
  const showVerification =
    step === "verify" || step === "verify-codes" || (managementVerification && !status?.fresh) || verificationExpanded;
  const passkeySelected =
    showVerification && Boolean(status?.passkeys && (!canVerifyWithAuthenticator || !verifyWithAuthenticator));
  const primaryFactorForm =
    step === "enroll-authenticator" || step === "resume-recovery" || step === "use-recovery-code";
  const offerSlackProof = primaryFactorForm && !slackPrimary && hadSlackPrimary;
  const offerAccessProof = primaryFactorForm && status?.accessIdentity?.available && !status.accessPrimary?.available;
  const showTrust =
    !settings &&
    (step === "enroll-factor" ||
      step === "enroll-authenticator" ||
      step === "confirm-authenticator" ||
      step === "verify");

  const visibleStep = status ? step : undefined;
  useEffect(() => {
    if (visibleStep && visibleStep !== "settings") stepHeading.current?.focus();
  }, [visibleStep, verifyWithAuthenticator]);

  useEffect(() => {
    if (!recoveryEnrollment || !canEnroll || busy) return undefined;
    const refreshRecovery = () => void reload().catch(() => undefined);
    window.addEventListener("focus", refreshRecovery);
    return () => window.removeEventListener("focus", refreshRecovery);
  }, [busy, canEnroll, recoveryEnrollment, reload]);

  if (!status) return error ? <p role="alert">{error}</p> : <output>Loading account protection…</output>;
  const canManage = status.fresh && !status.recoveryKeyAcknowledgmentRequired;
  const showAccessLink =
    status.accessIdentity?.available && status.state === "ready" && (step === "link-access" || showSettings);
  const showBackToVerification = !settings && !recoveryEnrollment && step === "use-recovery-code";

  return (
    <section className={settings ? "security-settings" : "security-gate"} aria-label="Account protection">
      <h2>{settings ? "Security" : "Protect your account"}</h2>
      <div aria-live="polite">{notice && <p>{notice}</p>}</div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div hidden={!passkeySelected && !offerSlackProof && !offerAccessProof}>{challenge.element}</div>
      <fieldset disabled={busy} className="security-controls">
        {stepTitles[step] && (
          <h3 ref={stepHeading} tabIndex={-1}>
            {stepTitles[step]}
          </h3>
        )}

        {step === "save-resume-key" && (
          <>
            <p>Save this key privately. You may need it to resume recovery within 24 hours.</p>
            <SecretConfirmation
              value={resumeKey}
              copyLabel="Copy resume key"
              savedLabel="I saved my recovery resume key"
              confirmLabel="Continue"
              saved={resumeKeySaved}
              onSaved={setResumeKeySaved}
              onCopy={() =>
                void run(async () => {
                  await navigator.clipboard.writeText(resumeKey);
                  setNotice("Recovery resume key copied.");
                })
              }
              onConfirm={() =>
                void run(async () => {
                  try {
                    await securityAction("acknowledge-resume-key", { resumeKey });
                  } catch (cause) {
                    if (cause instanceof ApiClientError && (cause.status === 401 || cause.status === 403)) {
                      setResumeKey("");
                      setResumeKeySaved(false);
                      if (cause.status === 403) await reload().catch(() => undefined);
                    }
                    throw cause;
                  }
                  setResumeKey("");
                  setResumeKeySaved(false);
                  await reload();
                  setNotice("Recovery resume key saved.");
                })
              }
            />
          </>
        )}

        {step === "save-codes" && (
          <>
            <p>Save these codes somewhere safe. Each code works once and appears only here.</p>
            <SecretConfirmation
              value={codes.join("\n")}
              copyLabel="Copy codes"
              savedLabel="I saved my recovery codes"
              confirmLabel={settings ? "Save recovery codes" : "Finish setup"}
              saved={saved}
              onSaved={setSaved}
              onCopy={() =>
                void run(async () => {
                  await navigator.clipboard.writeText(codes.join("\n"));
                  setNotice("Recovery codes copied.");
                })
              }
              onConfirm={() => void run(acknowledgeCodes)}
            />
          </>
        )}

        {(step === "generate-codes" || step === "expired-codes") && (
          <button type="button" className="primary-button" onClick={() => void run(generateCodes)}>
            {step === "expired-codes" ? "Generate new codes" : "Generate recovery codes to finish setup"}
          </button>
        )}

        {step === "enroll-factor" && (
          <>
            <p>Passkeys use your device PIN or biometrics.</p>
            <button type="button" className="primary-button" onClick={() => void run(addPasskey)}>
              Create a passkey
            </button>
            <button type="button" className="auth-text-action" onClick={() => setSetupAuthenticator(true)}>
              Set up authenticator app
            </button>
          </>
        )}

        {step === "enroll-authenticator" && (
          <form
            className="auth-form"
            onSubmit={(event) =>
              submit(event, async (values) => {
                const result = await securityAction<{ totpURI: string }>(
                  "setup-totp",
                  slackPrimary ? {} : { password: values.get("password") },
                );
                setUri(result.totpURI);
              })
            }
          >
            {slackPrimary ? (
              <p>Your recent {identityProvider} sign-in confirms the primary factor for authenticator setup.</p>
            ) : (
              <label>
                Account password
                <input name="password" type="password" autoComplete="current-password" required />
              </label>
            )}
            <button className="primary-button">Continue to authenticator setup</button>
          </form>
        )}

        {step === "confirm-authenticator" && (
          <form
            className="auth-form"
            onSubmit={(event) =>
              submit(event, async (values) => {
                await securityAction("confirm-totp", { code: values.get("code") });
                await verified();
              })
            }
          >
            <p>Scan this QR code in your authenticator app, or enter the setup key manually.</p>
            <div className="security-qr">
              <QRCode value={uri} size={192} />
            </div>
            <label>
              Setup key
              <input value={new URL(uri).searchParams.get("secret") ?? ""} readOnly />
            </label>
            <label>
              Authenticator code
              <input
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
              />
            </label>
            <button className="primary-button">Verify authenticator</button>
          </form>
        )}

        {(step === "enroll-authenticator" || step === "confirm-authenticator") && (
          <button
            type="button"
            className="auth-text-action"
            onClick={() => {
              setSetupAuthenticator(false);
              setUri("");
            }}
          >
            {settings ? "Cancel setup" : "Back to passkey setup"}
          </button>
        )}

        {step === "resume-recovery" && (
          <form
            className="auth-form"
            onSubmit={(event) =>
              submit(event, async (values) => {
                const result = await securityAction<{ success: boolean; resumeKey: string }>("resume-recovery", {
                  ...(slackPrimary ? {} : { password: values.get("password") }),
                  ...(status.recoveryResumeRequiresKey ? { resumeKey: values.get("resumeKey") } : {}),
                });
                setUri("");
                setSetupAuthenticator(false);
                setResumeKey(result.resumeKey);
                setResumeKeySaved(false);
                await reload();
                setNotice("Recovery resumed. Save your new one-time resume key before continuing.");
              })
            }
          >
            <p>
              {status.recoveryKeyAcknowledgmentRequired
                ? "The resume key for this session was not saved. Verify again to get a new one."
                : "Resume recovery with fresh proof and save your recovery resume key before restoring account protection."}
            </p>
            {slackPrimary ? (
              <p>Your recent {identityProvider} sign-in confirms the primary factor for this recovery step.</p>
            ) : (
              <label>
                Password to resume recovery
                <input name="password" type="password" autoComplete="current-password" required />
              </label>
            )}
            {status.recoveryResumeRequiresKey && (
              <label>
                Recovery resume key
                <input name="resumeKey" autoComplete="off" required />
              </label>
            )}
            <button className="primary-button">Resume recovery</button>
          </form>
        )}

        {step === "wait-for-recovery" && (
          <>
            <p>Refresh after saving the recovery resume key in the other session.</p>
            <button
              type="button"
              className="primary-button"
              onClick={() =>
                void run(async () => {
                  await reload();
                })
              }
            >
              Refresh status
            </button>
          </>
        )}

        {step === "use-recovery-code" && (
          <form
            className="auth-form"
            onSubmit={(event) =>
              submit(event, async (values) => {
                const result = await securityAction<{ success: boolean; resumeKey: string }>("recover", {
                  ...(slackPrimary ? {} : { password: values.get("password") }),
                  code: values.get("code"),
                  reset,
                });
                setResumeKey(result.resumeKey);
                setResumeKeySaved(false);
                setRecover(false);
                setReset(false);
                await reload();
              })
            }
          >
            <p>Use a recovery code or operator reset token to recover account protection.</p>
            {slackPrimary ? (
              <p>Your recent {identityProvider} sign-in confirms the primary factor for recovery.</p>
            ) : (
              <label>
                Account password
                <input name="password" type="password" autoComplete="current-password" required />
              </label>
            )}
            <label>
              {reset ? "Operator reset token" : "Recovery code"}
              <input name="code" autoComplete="off" required />
            </label>
            <label className="security-checkbox">
              <input type="checkbox" checked={reset} onChange={(event) => setReset(event.target.checked)} /> I have an
              operator reset token
            </label>
            <p>Recovery signs out other sessions and revokes trusted browsers.</p>
            <button className="primary-button">Recover account</button>
          </form>
        )}
        {showBackToVerification && (
          <button
            type="button"
            className="auth-text-action"
            onClick={() => {
              setRecover(false);
              setReset(false);
            }}
          >
            Back to verification
          </button>
        )}

        {showVerificationToggle && (
          <button
            type="button"
            className="auth-text-action"
            aria-expanded={verificationExpanded}
            onClick={() => setVerificationPanel(verificationExpanded ? null : verificationContext)}
          >
            {recoveryVerification ? "Verify with an existing factor" : "Verify again"}
          </button>
        )}

        {showVerification && (
          <>
            {passkeySelected && (
              <button
                type="button"
                className="primary-button"
                disabled={!challenge.ready}
                onClick={() => void run(passkeySignIn)}
              >
                Verify with passkey
              </button>
            )}
            {!passkeySelected && canVerifyWithAuthenticator && (
              <form
                className="auth-form"
                onSubmit={(event) =>
                  submit(event, async (values) => {
                    const result = await authClient.twoFactor.verifyTotp({
                      code: String(values.get("code")),
                      trustDevice: false,
                    });
                    if (result.error) throw new Error(result.error.message || "The code is invalid.");
                    await verified();
                  })
                }
              >
                <label>
                  Authenticator code
                  <input
                    name="code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    required
                  />
                </label>
                <button className="primary-button">Verify code</button>
              </form>
            )}
            {Boolean(status.passkeys && canVerifyWithAuthenticator) && (
              <button
                type="button"
                className="auth-text-action"
                onClick={() => setVerifyWithAuthenticator(passkeySelected)}
              >
                {passkeySelected ? "Use an authenticator code" : "Use a passkey"}
              </button>
            )}
          </>
        )}
        {step === "verify" && (
          <button type="button" className="auth-text-action" onClick={() => setRecover(true)}>
            Use a recovery code or operator reset
          </button>
        )}

        {offerSlackProof && (
          <div>
            <p>Your recent Slack sign-in expired. Enter your password or sign in with Slack again.</p>
            <button
              type="button"
              className="auth-text-action"
              disabled={!challenge.ready}
              onClick={() =>
                void run(async () => {
                  const result = await withAuthChallenge(challenge.token, () =>
                    authClient.signIn.social({
                      provider: "slack",
                      callbackURL: settings ? "/?view=settings" : "/",
                      errorCallbackURL: settings ? "/?view=settings&slackAuth=callback" : "/?slackAuth=callback",
                    }),
                  );
                  challenge.reset();
                  if (result.error) throw new Error(result.error.message || "Slack sign-in failed.");
                })
              }
            >
              Sign in with Slack again
            </button>
          </div>
        )}
        {offerAccessProof && (
          <button
            type="button"
            className="auth-text-action"
            disabled={!challenge.ready}
            onClick={() =>
              void run(async () => {
                try {
                  await api("/api/auth/access/sign-in", {
                    method: "POST",
                    headers: { "x-turnstile-token": challenge.token },
                    body: json({}),
                  });
                  await reload();
                } finally {
                  challenge.reset();
                }
              })
            }
          >
            Verify primary factor with Cloudflare Access
          </button>
        )}

        {showTrust && (
          <label>
            <input type="checkbox" checked={trust} onChange={(event) => setTrust(event.target.checked)} /> Trust this
            browser for 30 days
          </label>
        )}

        {showAccessLink && (
          <div>
            {showSettings && <h3>Cloudflare Access</h3>}
            {status.accessIdentity?.linked ? (
              <p>This account is linked to Cloudflare Access. Account protection is still required.</p>
            ) : (
              <>
                <p>Explicitly link the identity signed in at your installation’s Access gateway to this account.</p>
                <button
                  type="button"
                  className={step === "link-access" ? "primary-button" : undefined}
                  disabled={!status.fresh}
                  onClick={() =>
                    void run(async () => {
                      await api("/api/auth/access/link", { method: "POST", body: json({}) });
                      await reload();
                      if (!settings) await onComplete?.();
                    })
                  }
                >
                  Link current Access identity
                </button>
                {!status.fresh && <p>Verify account protection again to link your identity.</p>}
              </>
            )}
          </div>
        )}

        {showSettings && (
          <>
            <p>Verify a factor again before changing security settings. At least one active method must remain.</p>
            <button type="button" disabled={!canManage} onClick={() => setSetupAuthenticator(true)}>
              Add or replace an authenticator
            </button>
            <button type="button" disabled={!canManage} onClick={() => void run(addPasskey)}>
              Add passkey
            </button>
            {status.totp && (
              <button
                type="button"
                disabled={!status.fresh}
                onClick={() =>
                  void run(async () => {
                    await securityAction("remove-factor", { kind: "totp" });
                    await reload();
                  })
                }
              >
                Remove authenticator app
              </button>
            )}
            {methods.passkeys.map((key) => (
              <p key={key.id}>
                {key.name || "Passkey"}{" "}
                <button
                  type="button"
                  disabled={!status.fresh}
                  onClick={() =>
                    void run(async () => {
                      await securityAction("remove-factor", { kind: "passkey", id: key.id });
                      await reload();
                    })
                  }
                >
                  Remove passkey
                </button>
              </p>
            ))}
            <button type="button" disabled={!status.fresh} onClick={() => void run(generateCodes)}>
              Replace recovery codes
            </button>
            <h3>Trusted browsers</h3>
            {methods.browsers.length === 0 && <p>No trusted browsers.</p>}
            {methods.browsers.map((browser) => (
              <p key={browser.id}>
                {browser.name} — expires {new Date(browser.expires_at).toLocaleDateString()}{" "}
                <button
                  type="button"
                  disabled={!status.fresh}
                  onClick={() =>
                    void run(async () => {
                      await securityAction("revoke-trust", { id: browser.id });
                      await reload();
                    })
                  }
                >
                  Revoke browser
                </button>
              </p>
            ))}
          </>
        )}
      </fieldset>
      {!settings && (
        <footer className="security-footer">
          <button
            type="button"
            className="auth-text-action"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const result = await authClient.signOut();
                if (result.error) throw new Error(result.error.message || "Sign out failed.");
                await onComplete?.();
              })
            }
          >
            Sign out
          </button>
        </footer>
      )}
    </section>
  );
}
