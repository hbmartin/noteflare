import type { CommentBody } from "../shared/types";

/**
 * Converts between NoteFlare comments and Slack's rich text. Slack shows a comment as rich text and returns the
 * edited comment in the same form, so each direction keeps everything the comment editor can produce.
 */
export type RichTextStyle = { bold?: true; italic?: true; strike?: true; underline?: true; code?: true };
export type RichTextInline =
  | { type: "text"; text: string; style?: RichTextStyle }
  | { type: "link"; url: string; text?: string; style?: RichTextStyle }
  | { type: "user"; user_id: string };
export type SlackRichText = {
  type: "rich_text";
  elements: Array<{
    type: "rich_text_section" | "rich_text_quote" | "rich_text_preformatted";
    elements: RichTextInline[];
  }>;
};

const STYLES = ["bold", "italic", "strike", "underline", "code"] as const;
const SLACK_USER = /^[UW][A-Z0-9]+$/;
const SLACK_CHANNEL = /^[CG][A-Z0-9]+$/;
const TEXT_MAX = 8_000;
const DEPTH_MAX = 20;
const BLOCKS = {
  paragraph: "rich_text_section",
  quote: "rich_text_quote",
  codeBlock: "rich_text_preformatted",
} as const;

/** Block settings that a comment typed in Slack gets. Slack cannot return any other setting. */
const PLAIN_SETTINGS = new Map<string, unknown>([
  ["language", "text"],
  ["textColor", "default"],
  ["backgroundColor", "default"],
  ["textAlignment", "left"],
]);

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function webUrl(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol) ? value : null;
  } catch {
    return null;
  }
}

/** The text styles on a comment node, and whether Slack can show all of them. */
function commentStyle(node: Fields) {
  const names = new Set([
    ...Object.entries(fields(node.styles)).flatMap(([name, value]) => (value && value !== "default" ? [name] : [])),
    ...list(node.marks).map((mark) => String(fields(mark).type)),
  ]);
  const style: RichTextStyle = {};
  for (const name of STYLES) if (names.delete(name)) style[name] = true;
  return { style: Object.keys(style).length ? { style } : {}, complete: names.size === 0 };
}

const hasPlainSettings = (block: Fields) =>
  Object.entries({ ...fields(block.attrs), ...fields(block.props) }).every(
    ([name, value]) => value === null || value === undefined || value === "" || value === PLAIN_SETTINGS.get(name),
  );

/**
 * Renders a comment for Slack. `complete` is false when Slack cannot show some of it. Saving such a comment from
 * Slack would drop that part, so it can only be edited in NoteFlare.
 */
export function slackRichText(body: CommentBody | null, slackIds: ReadonlyMap<string, string>) {
  let complete = true;
  let remaining = TEXT_MAX;
  const elements: SlackRichText["elements"] = [];
  const take = (text: string) => {
    if (text.length <= remaining) {
      remaining -= text.length;
      return text;
    }
    complete = false;
    const kept = remaining ? `${text.slice(0, remaining)}…` : "";
    remaining = 0;
    return kept;
  };
  const push = (type: SlackRichText["elements"][number]["type"], inline: RichTextInline[]) => {
    const last = elements.at(-1);
    // Neighbouring paragraphs are split at their line breaks later, but code keeps its line breaks.
    if (last?.type === type && type !== "rich_text_preformatted")
      last.elements.push({ type: "text", text: "\n" }, ...inline);
    else elements.push({ type, elements: inline });
  };
  const inlineOf = (value: unknown, depth: number): RichTextInline[] => {
    if (typeof value === "string") {
      const text = take(value);
      return text ? [{ type: "text", text }] : [];
    }
    const node = fields(value);
    const { style, complete: styled } = commentStyle(node);
    if (!styled) complete = false;
    if (node.type === "hardBreak") return [{ type: "text", text: take("\n") || " " }];
    if (typeof node.text === "string") {
      const text = take(node.text);
      return text ? [{ type: "text", text, ...style }] : [];
    }
    if (node.type === "mention") {
      const attributes = { ...fields(node.attrs), ...fields(node.props) };
      const slackId = attributes.entityType === "user" ? slackIds.get(String(attributes.entityId)) : undefined;
      if (slackId && SLACK_USER.test(slackId)) return [{ type: "user", user_id: slackId }];
      complete = false;
      const text = take(`@${typeof attributes.label === "string" ? attributes.label : "Member"}`);
      return text ? [{ type: "text", text }] : [];
    }
    if (depth > DEPTH_MAX) {
      complete = false;
      return [];
    }
    const content = list(node.content).flatMap((child) => inlineOf(child, depth + 1));
    const url = node.type === "link" ? webUrl(node.href) : null;
    if (!url) {
      complete = false;
      return content;
    }
    const text = content.map((child) => ("text" in child ? (child.text ?? "") : "")).join("");
    const first = content[0];
    if (content.length > 1) complete = false;
    return text
      ? [{ type: "link", url, text, ...(first?.type === "text" && first.style ? { style: first.style } : {}) }]
      : [];
  };
  const visit = (value: unknown, depth: number) => {
    const node = fields(value);
    if (depth > DEPTH_MAX) {
      complete = false;
      return;
    }
    if (node.type === "doc") {
      for (const child of list(node.content)) visit(child, depth + 1);
      return;
    }
    const known = typeof node.type === "string" && Object.hasOwn(BLOCKS, node.type);
    if (!known || !hasPlainSettings(node)) complete = false;
    const content = typeof node.content === "string" ? [node.content] : list(node.content);
    push(
      known ? BLOCKS[node.type as keyof typeof BLOCKS] : "rich_text_section",
      content.flatMap((child) => inlineOf(child, depth + 1)),
    );
    const children = list(node.children);
    if (children.length) complete = false;
    for (const child of children) visit(child, depth + 1);
  };
  for (const block of Array.isArray(body) ? body : [body]) if (block) visit(block, 0);
  const shown = elements.filter((element) => element.elements.length);
  return {
    blocks: { type: "rich_text", elements: shown.length ? shown : [slackPlainSection(" ")] } satisfies SlackRichText,
    complete: complete && shown.length > 0,
  };
}

function slackPlainSection(text: string): SlackRichText["elements"][number] {
  return { type: "rich_text_section", elements: [{ type: "text", text }] };
}

export function slackPlainRichText(text: string): SlackRichText {
  return { type: "rich_text", elements: [slackPlainSection(text)] };
}

/** The Slack members mentioned in rich text that a person typed. */
export function richTextMentions(value: unknown) {
  const ids = new Set<string>();
  const visit = (node: unknown, depth: number) => {
    if (depth > DEPTH_MAX) return;
    const { type, user_id: userId, elements } = fields(node);
    if (type === "user" && typeof userId === "string" && SLACK_USER.test(userId)) ids.add(userId);
    for (const child of list(elements)) visit(child, depth + 1);
  };
  visit(value, 0);
  return [...ids];
}

type CommentNode = {
  type: string;
  text?: string;
  styles?: Record<string, boolean>;
  props?: Record<string, unknown>;
  href?: string;
  content?: CommentNode[];
  children?: CommentNode[];
};

function emojiText(element: Fields) {
  // Slack joins the code points of one emoji with hyphens.
  if (typeof element.unicode === "string" && /^[0-9a-f]{1,6}(?:-[0-9a-f]{1,6})*$/i.test(element.unicode)) {
    const points = element.unicode.split("-").map((point) => Number.parseInt(point, 16));
    if (points.every((point) => point <= 0x10ffff)) return String.fromCodePoint(...points);
  }
  return typeof element.name === "string" ? `:${element.name}:` : "";
}

/** The comment for rich text that a person typed in Slack. Only members found in `members` become mentions. */
export function richTextComment(
  value: unknown,
  members: ReadonlyMap<string, { id: string; name: string }>,
  teamId: string,
): CommentBody {
  const blocks: CommentNode[] = [];
  const inline = (raw: unknown): CommentNode => {
    const element = fields(raw);
    const style = fields(element.style);
    const styles = Object.fromEntries(STYLES.flatMap((name) => (style[name] === true ? [[name, true]] : [])));
    const text = (content: string): CommentNode => ({ type: "text", text: content, styles });
    switch (element.type) {
      case "user": {
        const member = typeof element.user_id === "string" ? members.get(element.user_id) : undefined;
        return member
          ? { type: "mention", props: { entityType: "user", entityId: member.id, label: member.name } }
          : text("@Slack member");
      }
      case "link": {
        const url = webUrl(element.url);
        const label = typeof element.text === "string" && element.text ? element.text : String(element.url ?? "");
        return url ? { type: "link", href: url, content: [text(label)] } : text(label);
      }
      case "emoji":
        return text(emojiText(element));
      case "broadcast":
        return text(`@${String(element.range ?? "channel")}`);
      case "channel": {
        // Slack gives no name with the channel, so a link keeps which one it was.
        const id = element.channel_id;
        if (typeof id !== "string" || !SLACK_CHANNEL.test(id)) return text("#channel");
        const href = `https://slack.com/app_redirect?${new URLSearchParams({ channel: id, team: teamId }).toString()}`;
        return { type: "link", href, content: [text("#channel")] };
      }
      case "date":
        return text(typeof element.fallback === "string" ? element.fallback : "");
      default:
        return text(typeof element.text === "string" ? element.text : "");
    }
  };
  /** Slack keeps line breaks inside the text. Each line is a block of its own in NoteFlare. */
  const lines = (elements: unknown, type: string, prefix = "") => {
    let line: CommentNode[] = prefix ? [{ type: "text", text: prefix, styles: {} }] : [];
    const end = () => {
      blocks.push({ type, props: {}, content: line, children: [] });
      line = [];
    };
    for (const node of list(elements).map(inline)) {
      const parts = node.type === "text" ? node.text!.split("\n") : [];
      if (parts.length < 2) {
        if (node.text !== "") line.push(node);
        continue;
      }
      for (const [index, part] of parts.entries()) {
        if (index) end();
        if (part) line.push({ ...node, text: part });
      }
    }
    end();
  };
  const visit = (raw: unknown, depth: number) => {
    const element = fields(raw);
    if (depth > DEPTH_MAX) return;
    if (element.type === "rich_text_list") {
      const indent = "  ".repeat(Math.min(8, Math.max(0, Number(element.indent) || 0)));
      const offset = Number(element.offset) || 0;
      for (const [index, item] of list(element.elements).entries())
        lines(
          fields(item).elements,
          "paragraph",
          `${indent}${element.style === "ordered" ? `${offset + index + 1}.` : "•"} `,
        );
    } else if (element.type === "rich_text_preformatted") {
      const code = list(element.elements)
        .map((child) => {
          const node = inline(child);
          return node.text ?? node.content?.[0]?.text ?? "";
        })
        .join("");
      blocks.push({
        type: "codeBlock",
        props: { language: "text" },
        content: code ? [{ type: "text", text: code, styles: {} }] : [],
        children: [],
      });
    } else if (element.type === "rich_text_quote") lines(element.elements, "quote");
    else if (element.type === "rich_text_section") lines(element.elements, "paragraph");
    else for (const child of list(element.elements)) visit(child, depth + 1);
  };
  visit(value, 0);
  while (blocks.length && !blocks.at(-1)!.content?.length) blocks.pop();
  return blocks;
}
