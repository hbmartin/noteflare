import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { operatorSnapshot } from "./operator-settings";
import { servePublic } from "./public-routing";

export { fetchPublic } from "./public-routing";

export default class PublicWorker extends WorkerEntrypoint<Env> {
  getOperatorSettings() {
    return operatorSnapshot(this.env, true);
  }

  override fetch(request: Request) {
    return servePublic(request, this.env, this.ctx);
  }
}
