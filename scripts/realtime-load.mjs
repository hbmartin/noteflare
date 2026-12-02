import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { bootstrapTestOwner, requestCookies } from "./local-test-owner.mjs";

const localBaseURL = "http://localhost:4173";
const baseURL = process.env.NOTES_LOAD_BASE_URL || localBaseURL;
const connectionCount = Number.parseInt(process.env.NOTES_LOAD_CONNECTIONS || "30", 10);
const holdMilliseconds = Number.parseInt(process.env.NOTES_LOAD_HOLD_MS || "5000", 10);
const email = process.env.NOTES_LOAD_EMAIL || "owner@example.test";
const password = process.env.NOTES_LOAD_PASSWORD || "password123";
const token = process.env.NOTES_LOAD_BOOTSTRAP_TOKEN || "e2e-bootstrap-token";
let server;

if (!Number.isInteger(connectionCount) || connectionCount < 1 || connectionCount > 100) {
  throw new Error("NOTES_LOAD_CONNECTIONS must be an integer between 1 and 100.");
}

async function waitForHealth() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${baseURL}/api/health`)).ok) return;
    } catch {
      // The local server is still starting.
    }
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${baseURL}.`);
}

function sessionCookie(response) {
  return requestCookies(response.headers.getSetCookie());
}

async function post(path, body, cookie = "") {
  return fetch(`${baseURL}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseURL,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function authenticate() {
  const install = await (await fetch(`${baseURL}/api/install`)).json();
  if (!install.initialized) {
    return requestCookies(
      await bootstrapTestOwner(post, {
        bootstrapToken: token,
        workspaceName: "Load Test Notes",
        name: "Load Test Owner",
        email,
        password,
      }),
    );
  }

  const response = await post("/api/auth/sign-in/email", { email, password, callbackURL: "/" });
  if (!response.ok) throw new Error(`Sign in failed (${response.status}).`);
  const cookie = sessionCookie(response);
  const result = await response.clone().json();
  if (!result.twoFactorRedirect) return cookie;
  const secret = process.env.NOTES_LOAD_TOTP_SECRET;
  const code =
    process.env.NOTES_LOAD_TOTP_CODE ||
    (secret ? await createOTP(new TextDecoder().decode(base32.decode(secret))).totp() : "");
  if (!code) throw new Error("Set NOTES_LOAD_TOTP_CODE or NOTES_LOAD_TOTP_SECRET for the enrolled load-test account.");
  const verified = await post("/api/auth/two-factor/verify-totp", { code, trustDevice: false }, cookie);
  if (!verified.ok) throw new Error(`Second-factor verification failed (${verified.status}).`);
  return sessionCookie(verified);
}

try {
  if (!process.env.NOTES_LOAD_BASE_URL) {
    const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    server = spawn(pnpm, ["dev:e2e"], { stdio: "inherit", env: process.env });
  }
  await waitForHealth();
  const cookie = await authenticate();
  if (!cookie) throw new Error("Authentication did not return a session cookie.");
  const treeResponse = await fetch(`${baseURL}/api/pages/tree`, { headers: { cookie, origin: baseURL } });
  if (!treeResponse.ok) throw new Error(`Page tree failed (${treeResponse.status}).`);
  const { pages } = await treeResponse.json();
  const page = pages.find((item) => item.kind === "document");
  if (!page) throw new Error("No document page is available for the load check.");

  const socketURL = new URL(`/parties/document/${page.id}~${page.contentEpoch}`, baseURL);
  socketURL.protocol = socketURL.protocol === "https:" ? "wss:" : "ws:";
  const sockets = Array.from(
    { length: connectionCount },
    () => new WebSocket(socketURL, { headers: { cookie, origin: baseURL } }),
  );
  await Promise.all(
    sockets.map(async (socket) => {
      await Promise.race([
        once(socket, "open"),
        delay(20_000).then(() => Promise.reject(new Error("A realtime connection timed out."))),
      ]);
    }),
  );
  console.log(`Opened ${sockets.length} authenticated realtime connections.`);
  await delay(holdMilliseconds);
  const closed = await Promise.all(
    sockets.map(async (socket) => {
      socket.close(1000, "load check complete");
      return Promise.race([once(socket, "close").then(() => true), delay(5_000).then(() => false)]);
    }),
  );
  const lingering = sockets.filter((_, index) => !closed[index]);
  for (const socket of lingering) socket.terminate();
  if (lingering.length) console.warn(`Force-closed ${lingering.length} realtime connections after cleanup timed out.`);
} finally {
  server?.kill("SIGTERM");
}
