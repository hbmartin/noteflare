import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { fetchPublicContent } from "./public-routing";

/** The public origin can request share handling and form submissions over this service binding. */
export class PublicContent extends WorkerEntrypoint<Env> {
  override fetch(request: Request) {
    return fetchPublicContent(request, this.env, this.ctx);
  }
}
