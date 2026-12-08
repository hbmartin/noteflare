import { applyD1Migrations, createExecutionContext, env, reset, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "./index";
import { listAudit } from "./audit";
import { enrollAccount, responseCookies, securityRequest } from "../../tests/helpers/security";

const ORIGIN = "http://example.test";
let source = 0;

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

/** Sends one request through the Worker with auditing on, from a fresh source so per-source limits stay clear. */
async function audited(cookie: string, path: string, body?: object) {
  const context = createExecutionContext();
  const response = await worker.fetch!(
    new Request(`${ORIGIN}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "cf-connecting-ip": `198.51.100.${(source = (source % 250) + 1)}`,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { ...env, AUDIT_ENABLED: "true" },
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

async function enrolledOwner() {
  const bootstrap = await securityRequest("", "/api/install/bootstrap", {
    bootstrapToken: "worker-bootstrap-token",
    workspaceName: "Security audit",
    name: "Owner",
    email: "owner@example.test",
    password: "password123",
  });
  const cookie = await enrollAccount(bootstrap);
  const owner = await env.DB.prepare("SELECT id FROM user WHERE email='owner@example.test'").first<{ id: string }>();
  return { cookie, ownerId: owner!.id };
}

async function securityEvents() {
  return (
    await env.DB.prepare(
      `SELECT actor_type,actor_id,action,target_type,target_id,outcome,metadata_json FROM audit_events
        WHERE substr(action,1,5)='auth.' ORDER BY committed_at,rowid`,
    ).all<{
      actor_type: string;
      actor_id: string | null;
      action: string;
      target_type: string;
      target_id: string | null;
      outcome: string;
      metadata_json: string;
    }>()
  ).results.map(({ metadata_json, ...event }) => ({ ...event, metadata: JSON.parse(metadata_json) }));
}

async function nextTotpCode(offset = 1) {
  const factor = await env.DB.prepare("SELECT secret FROM twoFactor").first<{ secret: string }>();
  const { symmetricDecrypt } = await import("better-auth/crypto");
  const { createOTP } = await import("@better-auth/utils/otp");
  const secret = await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: factor!.secret });
  return createOTP(secret).hotp(Math.floor(Date.now() / 30_000) + offset);
}

describe("security audit events", () => {
  it("records password and second-factor attempts without changing their responses", async () => {
    const { ownerId } = await enrolledOwner();
    const wrong = await audited("", "/api/auth/sign-in/email", { email: "owner@example.test", password: "wrong-pass" });
    expect(wrong.status).toBe(401);
    expect(
      (await audited("", "/api/auth/sign-in/email", { email: "nobody@example.test", password: "password123" })).status,
    ).toBe(401);
    const signIn = await audited("", "/api/auth/sign-in/email", {
      email: "OWNER@example.test",
      password: "password123",
    });
    expect(await signIn.clone().json()).toMatchObject({ twoFactorRedirect: true });
    const pending = responseCookies(signIn);
    expect((await audited(pending, "/api/auth/two-factor/verify-totp", { code: "000000" })).ok).toBe(false);
    const verified = await audited(pending, "/api/auth/two-factor/verify-totp", { code: await nextTotpCode() });
    expect(verified.status).toBe(200);

    expect(await securityEvents()).toEqual([
      {
        actor_type: "anonymous",
        actor_id: null,
        action: "auth.password",
        target_type: "user",
        target_id: ownerId,
        outcome: "failure",
        metadata: {},
      },
      {
        actor_type: "anonymous",
        actor_id: null,
        action: "auth.password",
        target_type: "user",
        target_id: null,
        outcome: "failure",
        metadata: {},
      },
      {
        actor_type: "user",
        actor_id: ownerId,
        action: "auth.password",
        target_type: "user",
        target_id: ownerId,
        outcome: "success",
        metadata: {},
      },
      {
        actor_type: "anonymous",
        actor_id: null,
        action: "auth.second_factor",
        target_type: "user",
        target_id: ownerId,
        outcome: "failure",
        metadata: { method: "totp" },
      },
      {
        actor_type: "user",
        actor_id: ownerId,
        action: "auth.second_factor",
        target_type: "user",
        target_id: ownerId,
        outcome: "success",
        metadata: { method: "totp" },
      },
    ]);
    // Emails, passwords and codes never reach the journal.
    const journal = JSON.stringify((await env.DB.prepare("SELECT * FROM audit_events").all()).results).toLowerCase();
    for (const secret of ["owner@example.test", "nobody@example.test", "wrong-pass", "password123", "000000"])
      expect(journal).not.toContain(secret);
  });

  it("records a locked second-factor attempt and an unknown passkey", async () => {
    const { ownerId } = await enrolledOwner();
    const pending = responseCookies(
      await audited("", "/api/auth/sign-in/email", { email: "owner@example.test", password: "password123" }),
    );
    // The account lock is reached across sign-in challenges; seed it rather than spending ten challenges.
    await env.DB.prepare("UPDATE account_security SET failed_attempts=10,locked_until=? WHERE user_id=?")
      .bind(Date.now() + 60_000, ownerId)
      .run();
    expect((await audited(pending, "/api/auth/two-factor/verify-totp", { code: "000000" })).status).toBe(429);
    expect(
      (await audited("", "/api/auth/passkey/verify-authentication", { response: { id: "not-registered" } })).status,
    ).toBe(403);

    const events = await securityEvents();
    expect(events).toContainEqual(
      expect.objectContaining({
        action: "auth.second_factor",
        target_id: ownerId,
        outcome: "failure",
        metadata: { method: "totp", reason: "locked" },
      }),
    );
    expect(events.at(-1)).toEqual({
      actor_type: "anonymous",
      actor_id: null,
      action: "auth.second_factor",
      target_type: "user",
      target_id: null,
      outcome: "failure",
      metadata: { method: "passkey", reason: "unknown_credential" },
    });
  });

  it("records recovery attempts, authenticator changes and sign-out", async () => {
    const { cookie, ownerId } = await enrolledOwner();
    const { codes, receipt } = await (
      await securityRequest(cookie, "/api/security/recovery-codes", {})
    ).json<{ codes: string[]; receipt: string }>();
    expect((await securityRequest(cookie, "/api/security/acknowledge-codes", { receipt })).status).toBe(200);
    const pending = responseCookies(
      await audited("", "/api/auth/sign-in/email", { email: "owner@example.test", password: "password123" }),
    );
    expect((await audited(pending, "/api/security/recover", { password: "wrong-pass", code: codes[0] })).status).toBe(
      403,
    );
    expect((await audited(pending, "/api/security/recover", { password: "password123", code: "invalid" })).status).toBe(
      403,
    );
    const recovered = await audited(pending, "/api/security/recover", { password: "password123", code: codes[0] });
    expect(recovered.status).toBe(200);
    const { resumeKey } = await recovered.json<{ resumeKey: string }>();
    let session = responseCookies(recovered, pending);
    expect((await securityRequest(session, "/api/security/acknowledge-resume-key", { resumeKey })).status).toBe(200);
    const setup = await securityRequest(session, "/api/security/setup-totp", { password: "password123" });
    const { totpURI } = await setup.json<{ totpURI: string }>();
    const { otpFromUri } = await import("../../tests/helpers/security");
    const confirmed = await audited(session, "/api/security/confirm-totp", { code: await otpFromUri(totpURI) });
    expect(confirmed.status).toBe(200);
    session = responseCookies(confirmed, session);
    expect((await audited(session, "/api/auth/sign-out", {})).status).toBe(200);

    expect(
      (await securityEvents())
        .filter((event) => event.action !== "auth.password" || event.outcome === "failure")
        .map(({ action, actor_type, outcome, metadata, target_id }) => ({
          action,
          actor_type,
          outcome,
          metadata,
          target_id,
        })),
    ).toEqual([
      {
        action: "auth.password",
        actor_type: "anonymous",
        outcome: "failure",
        metadata: { reason: "reauthentication" },
        target_id: ownerId,
      },
      {
        action: "auth.recovery",
        actor_type: "anonymous",
        outcome: "failure",
        metadata: { method: "recovery_code" },
        target_id: ownerId,
      },
      {
        action: "auth.recovery",
        actor_type: "user",
        outcome: "success",
        metadata: { method: "recovery_code" },
        target_id: ownerId,
      },
      {
        action: "auth.factor_added",
        actor_type: "user",
        outcome: "success",
        metadata: { method: "totp" },
        target_id: ownerId,
      },
      { action: "auth.sign_out", actor_type: "user", outcome: "success", metadata: {}, target_id: ownerId },
    ]);
  });

  it("filters the owner's audit view to security events and failures", async () => {
    const { ownerId } = await enrolledOwner();
    await audited("", "/api/auth/sign-in/email", { email: "owner@example.test", password: "wrong-pass" });
    await audited("", "/api/auth/sign-in/email", { email: "owner@example.test", password: "password123" });
    const workspace = await env.DB.prepare("SELECT id FROM workspaces").first<{ id: string }>();
    const auditEnv = { ...env, AUDIT_ENABLED: "true" as const };
    const failures = await listAudit(
      auditEnv,
      workspace!.id,
      new URLSearchParams({ category: "security", outcome: "failure" }),
    );
    expect(failures.events.map((event) => [event.action, event.outcome])).toEqual([["auth.password", "failure"]]);
    const forOwner = await listAudit(auditEnv, workspace!.id, new URLSearchParams({ target: ownerId }));
    expect(forOwner.events).toHaveLength(2);
    await expect(listAudit(auditEnv, workspace!.id, new URLSearchParams({ outcome: "maybe" }))).rejects.toThrow(
      "Choose success or failure.",
    );
    await expect(listAudit(auditEnv, workspace!.id, new URLSearchParams({ category: "pages" }))).rejects.toThrow(
      "Choose a valid audit category.",
    );
  });

  it("records nothing while auditing is off", async () => {
    await enrolledOwner();
    expect(
      (
        await SELF.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ email: "owner@example.test", password: "wrong-pass" }),
        })
      ).status,
    ).toBe(401);
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM audit_events").first()).toEqual({ count: 0 });
  });
});
