import { describe, expect, it } from "vitest";
import type { Task } from "../shared/tasks";
import type { SlackPageCard } from "./slack-blocks";
import { parseStatusValue, slackEntity, statusValue, unavailableSlackEntity } from "./slack-entity-metadata";
import type { SlackPageDetails } from "./slack-page-card";

const FORM = "0123456789abcdef0123456789abcdef";
const url = "https://notes.example.test/?page=page";
const card: SlackPageCard = {
  title: "Launch plan",
  excerpt: "Ship on Friday",
  kind: "document",
  spaceName: "General",
  editorName: "Viewer",
  updatedAt: 1_700_000_000_000,
  task: null,
};
const details: SlackPageDetails = {
  pageId: "page",
  createdAt: 1_600_000_000_000,
  changedAt: 1_700_000_005_000,
  creatorName: "Owner",
  creatorSlackId: "UOWNER",
  editorSlackId: null,
  assigneeSlackId: "UVIEWER",
  comments: { count: 2, latestAt: 1_700_000_001_000 },
  task: null,
};
const taskCard: SlackPageCard = { ...card, task: { status: "doing", assigneeName: "Viewer", dueDate: "2026-12-31" } };
const task = { title: "Launch plan", status: "todo", assigneeId: null, assigneeName: null, dueDate: null } as Task;

describe("Slack Work Objects", () => {
  it("describes a page with its people, times and open comments", () => {
    expect(slackEntity({ card, details }, { url, postedUrl: `${url}&x=1` })).toMatchObject({
      app_unfurl_url: `${url}&x=1`,
      url,
      external_ref: { id: "page" },
      entity_type: "slack#/entities/content_item",
      entity_payload: {
        attributes: { title: { text: "Launch plan" }, display_type: "Document", metadata_last_modified: 1_700_000_005 },
        fields: {
          description: { type: "string", value: "Ship on Friday", long: true },
          created_by: { user: { user_id: "UOWNER" } },
          last_modified_by: { user: { text: "Viewer" } },
          date_created: { value: 1_600_000_000 },
        },
        custom_fields: [{ key: "space", value: "General" }],
      },
      entity_comments: { count: 2, latest_timestamp: 1_700_000_001 },
    });
  });

  it("orders only the fields that it sends", () => {
    const { entity_payload: payload } = slackEntity({ card: { ...taskCard, excerpt: "" }, details }, { url });
    const {
      fields,
      custom_fields: custom,
      display_order: order,
    } = payload as {
      fields: object;
      custom_fields: Array<{ key: string }>;
      display_order: string[];
    };
    expect(order.toSorted()).toEqual([...Object.keys(fields), ...custom.map(({ key }) => key)].toSorted());
  });

  it("shows a task that this person cannot edit without any form", () => {
    const entity = slackEntity({ card: taskCard, details }, { url });
    expect(entity).toMatchObject({
      entity_type: "slack#/entities/task",
      entity_payload: {
        fields: {
          status: { value: "In progress", tag_color: "blue" },
          assignee: { user: { user_id: "UVIEWER" } },
          due_date: { value: "2026-12-31" },
        },
      },
    });
    expect(JSON.stringify(entity)).not.toContain('"edit"');
  });

  it("fills the form from the copy that a save is compared with", () => {
    const entity = slackEntity({ card: taskCard, details }, { url, form: { id: FORM, task } });
    expect(entity.entity_payload).toMatchObject({
      attributes: { title: { edit: { enabled: true } } },
      fields: {
        status: { value: "To do", edit: { select: { current_value: `todo:${FORM}` } } },
        assignee: { user: { text: "Unassigned" }, edit: { select: { fetch_options_dynamically: true } } },
        due_date: { edit: { enabled: true, optional: true } },
      },
    });
    expect(entity.entity_payload.fields).not.toHaveProperty("due_date.value");
  });

  it("does not pair a changed assignee with the previous person's Slack account", () => {
    const form = { id: FORM, task: { ...task, assigneeId: "other", assigneeName: "Someone else" } };
    expect(slackEntity({ card: taskCard, details }, { url, form }).entity_payload).toMatchObject({
      fields: { assignee: { user: { text: "Someone else" } } },
    });
  });

  it("stops showing content once its public link is revoked", () => {
    const entity = slackEntity(
      { card, details },
      { url, postedUrl: url, publicShare: { referenceId: "ref", state: "revoked" } },
    );
    expect(JSON.stringify(entity)).not.toContain("Ship on Friday");
    expect(entity.entity_payload).toMatchObject({
      custom_fields: [{ key: "space" }, { key: "public_link", value: "Revoked" }],
      actions: { overflow_actions: [{ action_id: "noteflare_unfurl_share_create", value: "ref" }] },
    });
  });

  it("offers no public share for a diagram", () => {
    const entity = slackEntity(
      { card: { ...card, kind: "diagram" }, details },
      { url, postedUrl: url, publicShare: { referenceId: "ref", state: "none" } },
    );
    expect(entity.entity_payload).not.toHaveProperty("actions");
  });

  it("names nothing about a page that is no longer available", () => {
    const entity = unavailableSlackEntity({ pageId: "page", url, postedUrl: url });
    expect(entity.external_ref).toEqual({ id: "page" });
    expect(JSON.stringify(entity)).not.toMatch(/Launch|General|Owner/);
  });

  it("reads back only its own status choices", () => {
    expect(parseStatusValue(statusValue("done", FORM))).toEqual({ status: "done", formId: FORM });
    for (const value of ["done", `later:${FORM}`, `done:${FORM}0`, null, 4]) expect(parseStatusValue(value)).toBeNull();
  });
});
