import { expect, it, vi } from "vitest";
import worker from "./platform-restore-wake-worker.mjs";

it("authenticates the temporary helper and targets only the maintenance pause RPC", async () => {
  const token = "x".repeat(32);
  const wakeForCooldownReset = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const getByName = vi.fn(() => ({ wakeForCooldownReset }));
  const env = { PLATFORM_RESTORE_WAKE_TOKEN: token, PLATFORM: { getByName } };
  const send = (method, authorization, bindings = env) =>
    worker.fetch(new Request("http://127.0.0.1", { method, headers: { authorization } }), bindings);

  expect((await send("POST", "")).status).toBe(403);
  expect((await send("POST", `Bearer ${"y".repeat(32)}`)).status).toBe(403);
  expect((await send("POST", "Bearer short", { ...env, PLATFORM_RESTORE_WAKE_TOKEN: "short" })).status).toBe(403);
  expect((await send("GET", `Bearer ${token}`)).status).toBe(405);
  expect(getByName).not.toHaveBeenCalled();

  expect((await send("POST", `Bearer ${token}`)).status).toBe(202);
  expect((await send("POST", `Bearer ${token}`)).status).toBe(409);
  expect(getByName.mock.calls).toEqual([["maintenance"], ["maintenance"]]);
  expect(wakeForCooldownReset.mock.calls).toEqual([[], []]);
});
