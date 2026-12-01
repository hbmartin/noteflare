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

it.each([
  { condition: "missing", target: {} },
  { condition: "failing", target: { wakeForCooldownReset: vi.fn().mockRejectedValue(new Error("RPC unavailable")) } },
])("returns an actionable 502 when the pause RPC is $condition", async ({ target }) => {
  const token = "x".repeat(32);
  const response = await worker.fetch(
    new Request("http://127.0.0.1", { method: "POST", headers: { authorization: `Bearer ${token}` } }),
    { PLATFORM_RESTORE_WAKE_TOKEN: token, PLATFORM: { getByName: () => target } },
  );

  expect(response.status).toBe(502);
  expect(await response.text()).toContain("Verify the PLATFORM binding and target Worker version.");
});
