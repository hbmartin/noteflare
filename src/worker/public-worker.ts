import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { operatorSnapshot } from "./operator-settings";
import { fetchPublic } from "./public-routing";
import { withUsage, addUsage } from "./usage";

export { fetchPublic } from "./public-routing";

export default class PublicWorker extends WorkerEntrypoint<Env> {
  getOperatorSettings() {
    return operatorSnapshot(this.env, true);
  }

  override fetch(request: Request) {
    return withUsage(this.env, "http.public", async (bindings) => {
      addUsage({ requests: 1 });
      const response = await fetchPublic(request, bindings, this.ctx);
      const length = response.headers.get("content-length");
      if (length && /^\d+$/.test(length)) addUsage({ bytes: Number(length) });
      return response;
    });
  }
}
