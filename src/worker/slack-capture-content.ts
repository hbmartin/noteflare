import { collapseWhitespace as singleLine } from "../shared/text";
import { HttpError } from "./http";
import type { SlackHistoryMessage, SlackUser } from "./slack";

export const MAX_CAPTURE_NAME_LOOKUPS = 50;

export const MAX_CAPTURE_MESSAGES = 2_000;
export const MAX_CAPTURE_MARKDOWN_BYTES = 2 * 1024 * 1024;
const MARKDOWN_SPECIAL = new Set([
  "\\",
  "`",
  "*",
  "_",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "#",
  "+",
  ".",
  "!",
  "|",
  ">",
  "~",
  "-",
]);

function escapeMarkdown(value: string) {
  return value.replace(/[\s\S]/gu, (character) => (MARKDOWN_SPECIAL.has(character) ? `\\${character}` : character));
}

function slackEntity(value: string) {
  return value.replace(/&(?:amp|lt|gt);/g, (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">" })[entity]!);
}

function safeHttpsLink(value: string, slackOnly = false) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (slackOnly && !(url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"))) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function slackLabel(value: string, fallback = "") {
  return escapeMarkdown(singleLine(slackEntity(value)) || singleLine(slackEntity(fallback)));
}

function link(value: string, href: string) {
  return `[${slackLabel(value, href)}](<${href.replaceAll(">", "%3E")}>)`;
}

export function slackDisplayName(user: SlackUser | undefined) {
  return singleLine(user?.profile?.display_name || user?.profile?.real_name || user?.real_name || user?.name || "");
}

/** Slack member IDs whose names a capture shows. Authors come first because lookups are capped. */
export function captureMemberIds(messages: readonly SlackHistoryMessage[]) {
  const authors = messages.flatMap((message) => (message.user ? [message.user] : []));
  const mentions = messages.flatMap((message) =>
    [...(message.text ?? "").matchAll(/<@([A-Z0-9]+)(?:\|[^>\n]*)?>/g)].map((match) => match[1]!),
  );
  return [...new Set([...authors, ...mentions])].slice(0, MAX_CAPTURE_NAME_LOOKUPS);
}

function captureTime(milliseconds: number, timeZone: string) {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  };
  const at = new Date(milliseconds);
  if (Number.isNaN(at.getTime())) throw new HttpError(422, "slack_source", "A Slack message timestamp is invalid.");
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
  } catch {
    // Slack can report a zone this runtime does not know.
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
  }
  return escapeMarkdown(formatter.format(at).replaceAll("\u202f", " "));
}

/** A one-line title from raw Slack text, without member IDs or link markup. */
export function captureTitle(value: string) {
  const readable = value.replace(/<([^>\n]+)>/g, (_match, token: string) => {
    const [address = "", label] = token.split("|", 2);
    if (address.startsWith("@")) return "@Slack member";
    if (address.startsWith("#")) return `#${label || "channel"}`;
    if (address.startsWith("!")) return label ? `@${label.replace(/^@/, "")}` : `@${address.slice(1).split("^")[0]}`;
    return label || address;
  });
  return singleLine(slackEntity(readable));
}

function messageText(value: string, names: ReadonlyMap<string, string>) {
  const pieces: string[] = [];
  let offset = 0;
  for (const match of value.matchAll(/<([^>\n]+)>/g)) {
    pieces.push(escapeMarkdown(slackEntity(value.slice(offset, match.index))));
    const token = match[1]!;
    if (token.startsWith("@"))
      pieces.push(slackLabel(`@${names.get(token.slice(1).split("|")[0]!) ?? "Slack member"}`));
    else if (token.startsWith("#")) pieces.push(slackLabel(`#${token.split("|")[1] ?? "channel"}`));
    else if (token.startsWith("!")) pieces.push(slackLabel(`@${token.split("|")[1] ?? "Slack group"}`));
    else {
      const [address, label] = token.split("|", 2);
      const href = safeHttpsLink(slackEntity(address ?? ""));
      pieces.push(href ? link(label ?? address ?? "", href) : slackLabel(label ?? token, address ?? token));
    }
    offset = match.index! + match[0].length;
  }
  pieces.push(escapeMarkdown(slackEntity(value.slice(offset))));
  return pieces.join("").trim();
}

export function captureMarkdown(input: {
  title: string;
  description?: string;
  permalink: string;
  capturedAt: number;
  messages: readonly SlackHistoryMessage[];
  names?: ReadonlyMap<string, string>;
  timeZone?: string;
}) {
  const names = input.names ?? new Map<string, string>();
  const timeZone = input.timeZone ?? "UTC";
  if (input.messages.length === 0 || input.messages.length > MAX_CAPTURE_MESSAGES)
    throw new HttpError(422, "thread_too_large", "This thread exceeds the capture limit of 2,000 messages.");
  const permalink = safeHttpsLink(input.permalink, true);
  if (!permalink) throw new HttpError(422, "slack_source", "The Slack source link is unavailable.");
  const lines = [`# ${escapeMarkdown(singleLine(input.title))}`, ""];
  if (input.description?.trim()) lines.push("## Description", "", escapeMarkdown(input.description.trim()), "");
  lines.push(
    "## Slack source",
    "",
    `Captured from Slack on ${captureTime(input.capturedAt, timeZone)}. ${link("View source", permalink)}`,
  );
  for (const message of input.messages) {
    if (!/^\d{1,16}\.\d{1,16}$/.test(message.ts))
      throw new HttpError(422, "slack_source", "A Slack message timestamp is invalid.");
    const author = message.user
      ? (names.get(message.user) ?? "Slack member")
      : singleLine(message.bot_profile?.name ?? "") || singleLine(message.username ?? "") || "Slack app";
    lines.push("", `### ${escapeMarkdown(author)} · ${captureTime(Number(message.ts) * 1000, timeZone)}`, "");
    lines.push(messageText(message.text ?? "", names));
    for (const reaction of message.reactions ?? []) {
      if (typeof reaction.name !== "string") continue;
      const name = reaction.name.trim();
      if (name && !/\s/.test(name) && Number.isSafeInteger(reaction.count) && reaction.count! > 0)
        lines.push("", `Reaction: ${escapeMarkdown(name)} × ${reaction.count}`);
    }
    for (const file of message.files ?? []) {
      const name = singleLine(file.title ?? "") || singleLine(file.name ?? "") || "Slack attachment";
      const href = safeHttpsLink(file.permalink ?? "", true);
      lines.push("", href ? `Attachment: ${link(name, href)}` : `Attachment: ${escapeMarkdown(name)}`);
    }
    for (const attachment of message.attachments ?? []) {
      const name = singleLine(attachment.title ?? "") || "Slack attachment";
      const href = safeHttpsLink(attachment.title_link ?? "");
      lines.push("", href ? `Attachment: ${link(name, href)}` : `Attachment: ${escapeMarkdown(name)}`);
    }
  }
  const markdown = lines.join("\n").trimEnd() + "\n";
  if (new TextEncoder().encode(markdown).length > MAX_CAPTURE_MARKDOWN_BYTES)
    throw new HttpError(413, "thread_too_large", "This capture exceeds the 2 MiB content limit.");
  return markdown;
}
