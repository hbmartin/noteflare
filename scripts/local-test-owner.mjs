import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";

export const requestCookies = (cookies) => cookies.map((cookie) => cookie.split(";", 1)[0]).join("; ");

export async function bootstrapTestOwner(post, { bootstrapToken, workspaceName, name, email, password }) {
  const steps = async (path, body, cookie) => {
    const response = await post(path, body, cookie);
    if (!response.ok) throw new Error(`${path} failed (${response.status}).`);
    return response;
  };
  const response = await steps("/api/install/bootstrap", { bootstrapToken, workspaceName, name, email, password });
  const cookie = requestCookies(response.headers.getSetCookie());
  const setup = await steps("/api/security/setup-totp", { password }, cookie);
  const { totpURI } = await setup.json();
  const secret = new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")));
  const verified = await steps("/api/security/confirm-totp", { code: await createOTP(secret).totp() }, cookie);
  const cookies = verified.headers.getSetCookie();
  const complete = requestCookies(cookies);
  const codes = await steps("/api/security/recovery-codes", {}, complete);
  const { receipt } = await codes.json();
  await steps("/api/security/acknowledge-codes", { receipt }, complete);
  return cookies;
}
