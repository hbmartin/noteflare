import { constantTimeEqual } from "../src/shared/security.ts";

// Run through Wrangler remote development on loopback for the duration of a restore.
export default {
  async fetch(request, env) {
    const token = env.PLATFORM_RESTORE_WAKE_TOKEN;
    const authorization = request.headers.get("authorization");
    if (!token || token.length < 32 || !authorization || !constantTimeEqual(authorization, `Bearer ${token}`))
      return new Response("Forbidden", { status: 403 });
    if (request.method !== "POST") return new Response("Use POST", { status: 405 });

    try {
      const scheduled = await env.PLATFORM.getByName("maintenance").wakeForCooldownReset();
      return scheduled
        ? new Response("Pause check scheduled", { status: 202 })
        : new Response("Request the pause in Data Studio first", { status: 409 });
    } catch {
      return new Response(
        "Could not schedule the pause check. Verify the PLATFORM binding and target Worker version.",
        {
          status: 502,
        },
      );
    }
  },
};
