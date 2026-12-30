import type { z } from "zod";
import {
  pageMutationResultSchema,
  type SIDEBAR_SAVE_STATUS,
  type pluginToolContracts,
} from "../shared/plugin-contracts";
import type { Env } from "./env";
import { HttpError } from "./http";
import { SIDEBAR_REVIEW_PATH, type SidebarSave } from "./mcp-sidebar-saves";
import type { McpAccess } from "./oauth";
import { pageForMember, type PageRow } from "./page-access";

export type SidebarSaveStatus = z.infer<(typeof pluginToolContracts)[typeof SIDEBAR_SAVE_STATUS]["outputSchema"]>;

export async function resolveSidebarSaveStatus(
  env: Env,
  access: McpAccess,
  save: SidebarSave,
  roomMutationReceipt: (env: Env, page: PageRow, id: string, inputHash: string) => Promise<{ sequence: number } | null>,
): Promise<SidebarSaveStatus> {
  if (save.grant_id !== access.grantId)
    throw new HttpError(404, "save_unavailable", "This save request is unavailable.");
  const readable = async (pageId: string) => {
    try {
      return await pageForMember(env, access.member, pageId);
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  };
  if (save.state === "pending") {
    if (save.expires_at <= Date.now()) return { state: "expired" };
    if (save.page_id && !(await readable(save.page_id))) return { state: "pending", errorCode: "page_unavailable" };
    return { state: "pending" };
  }
  if (save.state === "declined") return { state: "declined" };
  let receipt: unknown;
  try {
    receipt = await receiptFor(env, access.grantId, save.operation_id, save.tool_name, save.input_hash);
  } catch (error) {
    if (error instanceof HttpError && error.code === "operation_id_reused")
      return { state: "failed", errorCode: error.code };
    throw error;
  }
  const savedReceipt = pageMutationResultSchema.safeParse(receipt);
  if (savedReceipt.success)
    return (await readable(savedReceipt.data.id))
      ? { state: "saved", receipt: savedReceipt.data }
      : { state: "saved", errorCode: "page_unavailable" };
  if (save.page_id && save.content_epoch !== null) {
    const page = await readable(save.page_id);
    // Only the current epoch has a live room. A retired or invented epoch is never addressed.
    if (page?.content_epoch === save.content_epoch) {
      const prior = await roomMutationReceipt(
        env,
        page,
        `mcp:v2:${access.grantId}:${save.operation_id}`,
        save.input_hash,
      );
      if (prior)
        return {
          state: "saved",
          receipt: {
            id: page.id,
            title: page.title,
            url: new URL(`/?page=${page.id}`, env.BETTER_AUTH_URL).href,
            revision: prior.sequence,
            operationId: save.operation_id,
          },
        };
    }
  }
  if (save.state === "failed" && save.error_code !== "save_expired")
    return { state: "failed", errorCode: save.error_code ?? "save_rejected" };
  if (save.state === "saved" || save.error_code === "save_expired" || save.expires_at <= Date.now())
    return { state: "failed", errorCode: "operation_receipt_unverifiable" };
  return { state: "approved" };
}

export async function receiptFor(env: Env, grantId: string, operationId: string, toolName: string, inputHash: string) {
  const row = await env.DB.prepare(
    "SELECT tool_name,input_hash,result_json FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?",
  )
    .bind(grantId, operationId)
    .first<{ tool_name: string; input_hash: string; result_json: string }>();
  if (!row) return null;
  if (row.tool_name !== toolName || row.input_hash !== inputHash)
    throw new HttpError(409, "operation_id_reused", "This operation ID was used with different input.");
  return JSON.parse(row.result_json) as unknown;
}

/** App-only bootstrap metadata. No drafts, receipt details or operation inputs. */
export async function openSidebarReviews(env: Env, access: McpAccess) {
  const rows =
    await env.DB.prepare(`SELECT id,page_id,content_epoch FROM mcp_sidebar_saves WHERE grant_id=? AND channel='sidebar'
 AND ((state='pending' AND expires_at>?) OR (state='approved' AND expires_at>?))
 ORDER BY expires_at DESC,id LIMIT 10`)
      .bind(access.grantId, Date.now(), Date.now() - 120000)
      .all<{ id: string; page_id: string | null; content_epoch: number | null }>();
  const reviews = [];
  for (const row of rows.results) {
    if (row.page_id !== null) {
      try {
        await pageForMember(env, access.member, row.page_id);
      } catch (error) {
        if (error instanceof HttpError && (error.status === 403 || error.status === 404)) continue;
        throw error;
      }
    }
    reviews.push({
      id: row.id,
      pageId: row.page_id,
      epoch: row.content_epoch,
      reviewUrl: new URL(SIDEBAR_REVIEW_PATH + row.id, env.BETTER_AUTH_URL).href,
    });
  }
  return reviews;
}
