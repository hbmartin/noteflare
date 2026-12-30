import type { SidebarSaveInput } from "../shared/plugin-contracts";
import { seal, unseal } from "./ai-auth";
import type { Env } from "./env";
import { HttpError, sha256 } from "./http";

const APPROVAL_TTL = 10 * 60_000;
const MAX_OUTSTANDING_SAVES = 10;
export const SIDEBAR_REVIEW_PATH = "/oauth/sidebar-saves/";

export type ReviewChannel = "sidebar" | "conversation";
export type ReviewedSaveInput =
  | SidebarSaveInput
  | {
      kind: "append";
      input: Omit<Extract<SidebarSaveInput, { kind: "update" }>["input"], "command"> & {
        command: { type: "insert_content"; insert_content: { content: string; position: { type: "end" } } };
      };
    };

export type SidebarSave = {
  id: string;
  grant_id: string;
  operation_id: string;
  tool_name: "create_page" | "update_page";
  input_hash: string;
  page_id: string | null;
  content_epoch: number | null;
  draft_sealed: string | null;
  state: "pending" | "approved" | "declined" | "failed" | "saved";
  error_code: string | null;
  expires_at: number;
  channel: ReviewChannel;
};

function draftContext(row: Pick<SidebarSave, "id" | "grant_id" | "input_hash">) {
  return `mcp-sidebar-save:${row.id}:${row.grant_id}:${row.input_hash}`;
}

export async function readSidebarSave(env: Env, id: string) {
  const row = await env.DB.prepare("SELECT * FROM mcp_sidebar_saves WHERE id=?").bind(id).first<SidebarSave>();
  if (!row) throw new HttpError(404, "save_unavailable", "This save request is unavailable.");
  return row;
}

export async function storeSidebarSave(
  env: Env,
  grantId: string,
  channel: ReviewChannel,
  change: ReviewedSaveInput,
  validateNew: () => Promise<void>,
) {
  const operation = change.input.operation_id;
  const tool = change.kind === "create" ? "create_page" : "update_page";
  // Match the write pipeline's receipt identity, including omitted create parent IDs.
  const input =
    change.kind === "create" ? { ...change.input, parent_id: change.input.parent_id ?? null } : change.input;
  const hash = await sha256(JSON.stringify(input));
  type ApprovalRow = Pick<SidebarSave, "id" | "tool_name" | "input_hash" | "expires_at" | "channel">;
  const existing = () =>
    env.DB.prepare(
      "SELECT id,tool_name,input_hash,expires_at,channel FROM mcp_sidebar_saves WHERE grant_id=? AND operation_id=?",
    )
      .bind(grantId, operation)
      .first<ApprovalRow>();
  const result = (approval: ApprovalRow) => {
    if (approval.tool_name !== tool || approval.input_hash !== hash || approval.channel !== channel)
      throw new HttpError(409, "operation_id_reused", "This operation ID was used with different input.");
    return {
      approvalId: approval.id,
      reviewUrl: new URL(SIDEBAR_REVIEW_PATH + approval.id, env.BETTER_AUTH_URL).href,
      expiresAt: approval.expires_at,
    };
  };
  const replay = await existing();
  if (replay) return result(replay);
  try {
    await validateNew();
  } catch (error) {
    if (error instanceof HttpError && error.code === "page_changed") {
      // A concurrent request can store and apply this operation while the snapshot is being checked.
      const concurrent = await existing();
      if (concurrent) return result(concurrent);
    }
    throw error;
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const encrypted = await seal(
    env.BETTER_AUTH_SECRET,
    draftContext({ id, grant_id: grantId, input_hash: hash }),
    change,
  );
  // Each channel has its own limit: the sidebar cannot show or clear proposals made in chat.
  const inserted = await env.DB.prepare(
    `INSERT INTO mcp_sidebar_saves (id,grant_id,operation_id,tool_name,input_hash,page_id,content_epoch,draft_sealed,expires_at,channel)
     SELECT ?,?,?,?,?,?,?,?,?,? WHERE
       (SELECT COUNT(*) FROM mcp_sidebar_saves WHERE grant_id=? AND channel=? AND expires_at>? AND state IN ('pending','approved')) < ?
     ON CONFLICT(grant_id,operation_id) DO NOTHING RETURNING id,tool_name,input_hash,expires_at,channel`,
  )
    .bind(
      id,
      grantId,
      operation,
      tool,
      hash,
      change.kind === "create" ? null : change.input.page_id,
      change.kind === "create" ? null : change.input.expected_content_epoch,
      encrypted,
      now + APPROVAL_TTL,
      channel,
      grantId,
      channel,
      now,
      MAX_OUTSTANDING_SAVES,
    )
    .first<ApprovalRow>();
  const approval = inserted ?? (await existing());
  if (!approval) throw new HttpError(429, "too_many_pending_saves", "Review or decline a pending save first.");
  return result(approval);
}

export function openSidebarDraft(env: Env, save: SidebarSave) {
  if (!save.draft_sealed || save.expires_at <= Date.now())
    throw new HttpError(410, "save_expired", "This save request expired.");
  return unseal<ReviewedSaveInput>(env.BETTER_AUTH_SECRET, draftContext(save), save.draft_sealed);
}

export async function decideSidebarSave(env: Env, id: string, approve: boolean) {
  await env.DB.prepare(
    `UPDATE mcp_sidebar_saves SET state=?,draft_sealed=CASE WHEN ? THEN draft_sealed ELSE NULL END
       WHERE id=? AND state='pending' AND expires_at>? AND draft_sealed IS NOT NULL`,
  )
    .bind(approve ? "approved" : "declined", approve ? 1 : 0, id, Date.now())
    .run();
  return readSidebarSave(env, id);
}

export async function finishSidebarSave(
  env: Env,
  id: string,
  errorCode: string | null,
  state: "approved" | "pending" = "approved",
) {
  await env.DB.prepare(
    `UPDATE mcp_sidebar_saves SET state=?,error_code=?,draft_sealed=NULL
      WHERE id=? AND state=? AND (state='approved' OR expires_at>?)`,
  )
    .bind(errorCode ? "failed" : "saved", errorCode, id, state, Date.now())
    .run();
}
