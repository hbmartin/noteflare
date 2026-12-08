import {
  BlockNoteSchema,
  createCodeBlockSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
  type Extension,
} from "@blocknote/core";
import { createReactInlineContentSpec } from "@blocknote/react";
import { useEffect, useRef, useState } from "react";
import { mentionInlineConfig } from "../shared/mention-spec";
import { dateMentionInlineConfig } from "../shared/date-mention-spec";
import { dateMentionFromProps, dateMentionWireProps, formatDateMention } from "../shared/date-mentions";
import type { PagePreview } from "../shared/types";
import { api } from "./api";
import { coreBlockSpecs, inlineMathSpec } from "./editor-blocks";
import { DateMentionChip } from "./DateMentionChip";
import { featureBlockSpecs, featureInlineSpecs } from "./editor-feature-blocks";
import { PAGE_NAVIGATE_EVENT } from "./page-links";
import { cancelPagePrefetch, schedulePagePrefetch } from "./page-prefetch";

export { PAGE_NAVIGATE_EVENT };

const previewCache = new Map<string, Promise<PagePreview>>();

export function invalidatePagePreview(pageId: string) {
  previewCache.delete(pageId);
}

export function invalidateAllPagePreviews() {
  previewCache.clear();
}

function loadPreview(pageId: string) {
  let pending = previewCache.get(pageId);
  if (!pending) {
    pending = api<{ preview: PagePreview }>(`/api/pages/${pageId}/preview`).then((data) => data.preview);
    previewCache.set(pageId, pending);
    pending.catch(() => previewCache.delete(pageId));
  }
  return pending;
}

type MentionDisplay = "inline" | "card";
const MENTION_DISPLAYS: { value: MentionDisplay; label: string }[] = [
  { value: "inline", label: "Display as mention" },
  { value: "card", label: "Display as card" },
];

/** Lets editors switch a page mention between an inline chip and a preview card. */
function MentionDisplayMenu({
  label,
  display,
  open,
  setOpen,
  onChange,
}: {
  label: string;
  display: MentionDisplay;
  open: boolean;
  setOpen: (open: boolean) => void;
  onChange: (display: MentionDisplay) => void;
}) {
  return (
    <span className="mention-options">
      <button
        type="button"
        className="mention-options-toggle"
        aria-label={`Display options for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        …
      </button>
      {open && (
        <span
          role="menu"
          tabIndex={-1}
          className="mention-options-menu"
          onKeyDown={(event) => {
            if (event.key === "Escape") setOpen(false);
          }}
        >
          {MENTION_DISPLAYS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={display === option.value}
              onClick={() => {
                setOpen(false);
                if (option.value !== display) onChange(option.value);
              }}
            >
              {option.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

export function MentionChip({
  entityType,
  entityId,
  label,
  display = "inline",
  contentRef,
  onDisplayChange,
}: {
  entityType: "page" | "user";
  entityId: string;
  label: string;
  display?: "inline" | "card";
  contentRef: (element: HTMLElement | null) => void;
  /** Present only while the editor is editable. */
  onDisplayChange?: ((display: "inline" | "card") => void) | undefined;
}) {
  const [preview, setPreview] = useState<PagePreview | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const intent = useRef(false);
  const menuTimer = useRef<number | undefined>(undefined);
  const card = entityType === "page" && display === "card";

  useEffect(() => {
    let active = card;
    if (card)
      void loadPreview(entityId).then(
        (loaded) => {
          if (active) setPreview(loaded);
        },
        () => {
          if (active) setPreviewFailed(true);
        },
      );
    return () => {
      active = false;
    };
  }, [card, entityId]);
  useEffect(() => () => window.clearTimeout(menuTimer.current), []);

  const showPreview = () => {
    window.clearTimeout(menuTimer.current);
    if (entityType !== "page") return;
    intent.current = true;
    if (card) {
      if (preview) schedulePagePrefetch(entityId, preview.page.kind);
      return;
    }
    setOpen(true);
    void loadPreview(entityId)
      .then((loaded) => {
        setPreview(loaded);
        // The preview names the page kind, which decides what opening it requests.
        if (intent.current) schedulePagePrefetch(entityId, loaded.page.kind);
      })
      .catch(() => setPreview(null));
  };
  const hidePreview = () => {
    setOpen(false);
    intent.current = false;
    cancelPagePrefetch();
    // A short delay keeps the menu open while the pointer crosses the gap to it.
    window.clearTimeout(menuTimer.current);
    menuTimer.current = window.setTimeout(() => setMenuOpen(false), 150);
  };
  const navigate = () => window.dispatchEvent(new CustomEvent(PAGE_NAVIGATE_EVENT, { detail: entityId }));
  const menu = onDisplayChange && (
    <MentionDisplayMenu
      label={label}
      display={display}
      open={menuOpen}
      setOpen={setMenuOpen}
      onChange={onDisplayChange}
    />
  );

  if (entityType === "user") {
    return (
      <span ref={contentRef} className="mention-chip mention-user">
        @{label}
      </span>
    );
  }

  if (card) {
    return (
      <span
        ref={contentRef}
        className="mention-wrap mention-card-wrap"
        onMouseEnter={showPreview}
        onMouseLeave={hidePreview}
      >
        <button type="button" className="mention-card" onClick={navigate}>
          <span className="mention-card-icon" aria-hidden="true">
            {preview?.page.icon ?? "□"}
          </span>
          <span className="mention-card-body">
            <strong>{preview?.page.title || label}</strong>
            <span>
              {preview
                ? preview.excerpt || "No preview yet."
                : previewFailed
                  ? "Preview unavailable."
                  : "Loading preview…"}
            </span>
          </span>
        </button>
        {menu}
      </span>
    );
  }

  return (
    <span ref={contentRef} className="mention-wrap" onMouseEnter={showPreview} onMouseLeave={hidePreview}>
      <button
        type="button"
        className="mention-chip mention-page"
        onFocus={showPreview}
        onBlur={hidePreview}
        onClick={navigate}
      >
        @{label}
      </button>
      {menu}
      {open && (
        <span className="mention-preview" role="tooltip">
          {preview ? (
            <>
              <strong>
                {preview.page.icon ?? "□"} {preview.page.title}
              </strong>
              <span>{preview.excerpt || "No preview yet."}</span>
            </>
          ) : (
            <span>Loading preview…</span>
          )}
        </span>
      )}
    </span>
  );
}

const mentionInlineSpec = createReactInlineContentSpec(mentionInlineConfig, {
  render: ({ inlineContent, contentRef, editor, updateInlineContent }) => (
    <MentionChip
      entityType={inlineContent.props.entityType}
      entityId={inlineContent.props.entityId}
      label={inlineContent.props.label}
      display={inlineContent.props.display}
      contentRef={contentRef}
      onDisplayChange={
        inlineContent.props.entityType === "page" && editor.isEditable
          ? (display) => {
              // The editor can turn read-only after this view rendered, for example when the page is locked.
              if (editor.isEditable)
                updateInlineContent({ type: "mention", props: { ...inlineContent.props, display } });
            }
          : undefined
      }
    />
  ),
  toExternalHTML: ({ inlineContent, contentRef }) => <span ref={contentRef}>@{inlineContent.props.label}</span>,
});

const dateMentionInlineSpec = createReactInlineContentSpec(dateMentionInlineConfig, {
  render: ({ inlineContent, contentRef, updateInlineContent }) => {
    const value = dateMentionFromProps(inlineContent.props);
    return value ? (
      <DateMentionChip
        value={value}
        contentRef={contentRef}
        update={(next) => updateInlineContent({ type: "dateMention", props: dateMentionWireProps(next) })}
      />
    ) : (
      <span ref={contentRef}>Date</span>
    );
  },
  toExternalHTML: ({ inlineContent, contentRef }) => {
    const value = dateMentionFromProps(inlineContent.props);
    return <span ref={contentRef}>{value ? formatDateMention(value) : "Date"}</span>;
  },
});

const codeLanguages = {
  text: { name: "Plain text" },
  javascript: { name: "JavaScript", aliases: ["js"] },
  typescript: { name: "TypeScript", aliases: ["ts"] },
  json: { name: "JSON" },
  html: { name: "HTML" },
  css: { name: "CSS" },
  bash: { name: "Bash", aliases: ["sh"] },
  python: { name: "Python", aliases: ["py"] },
  sql: { name: "SQL" },
  markdown: { name: "Markdown", aliases: ["md"] },
};
export function codeLanguageForPicker(language: string) {
  return Object.hasOwn(codeLanguages, language) ? language : "text";
}
const codeBlockBase = createCodeBlockSpec({ supportedLanguages: codeLanguages });
const codeBlock = {
  ...codeBlockBase,
  implementation: {
    ...codeBlockBase.implementation,
    render: function (
      this: ThisParameterType<typeof codeBlockBase.implementation.render>,
      block: Parameters<typeof codeBlockBase.implementation.render>[0],
      editor: Parameters<typeof codeBlockBase.implementation.render>[1],
    ): ReturnType<typeof codeBlockBase.implementation.render> {
      const rendered = codeBlockBase.implementation.render.call(
        this,
        {
          ...block,
          props: {
            ...block.props,
            language: codeLanguageForPicker(block.props.language),
          },
        },
        editor,
      );
      if (this.renderType !== "nodeView" || !rendered.contentDOM) return rendered;

      const code = rendered.contentDOM;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "code-copy-button";
      button.textContent = "Copy code";
      button.contentEditable = "false";
      button.setAttribute("aria-label", "Copy code");
      rendered.dom.appendChild(button);

      let destroyed = false;
      let resetTimer: number | undefined;
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(code.textContent ?? "");
          if (destroyed) return;
          window.clearTimeout(resetTimer);
          button.textContent = "Copied";
          resetTimer = window.setTimeout(() => {
            button.textContent = "Copy code";
          }, 2_000);
        } catch {
          if (destroyed) return;
          window.clearTimeout(resetTimer);
          button.textContent = "Copy failed";
        }
      };
      const onClick = () => void copy();
      button.addEventListener("click", onClick);

      return {
        ...rendered,
        ignoreMutation: (mutation) => {
          // Only the copy control belongs to us. Native edits beside contentDOM
          // must still reach ProseMirror, including mobile paragraph splits.
          if (mutation.type !== "selection" && button.contains(mutation.target)) return true;
          return rendered.ignoreMutation?.(mutation) ?? false;
        },
        destroy: () => {
          destroyed = true;
          window.clearTimeout(resetTimer);
          button.removeEventListener("click", onClick);
          rendered.destroy?.();
        },
      };
    },
  },
};

function extendTableRowIdentity(extension: Extension) {
  return {
    ...extension,
    tiptapExtensions: extension.tiptapExtensions?.map((node) =>
      node.name === "tableRow"
        ? node.extend({
            addAttributes(this: { parent?: () => Record<string, unknown> }) {
              return { ...this.parent?.(), apiRowId: { default: "", rendered: false } };
            },
          })
        : node,
    ),
  };
}

const tableBlock = {
  ...defaultBlockSpecs.table,
  extensions: defaultBlockSpecs.table.extensions?.map((factory) => {
    return typeof factory === "function"
      ? (...args: Parameters<typeof factory>) => extendTableRowIdentity(factory(...args))
      : extendTableRowIdentity(factory);
  }),
};
export const notesSchema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, table: tableBlock, codeBlock, ...coreBlockSpecs, ...featureBlockSpecs },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mention: mentionInlineSpec,
    dateMention: dateMentionInlineSpec,
    inlineMath: inlineMathSpec,
    ...featureInlineSpecs,
  },
  styleSpecs: defaultStyleSpecs,
});

// Imported Slack replies use these blocks and the same verified mention chip as documents.
// Keep the comment surface smaller than the document editor (no embeds or attachments).
export const notesCommentSchema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph: defaultBlockSpecs.paragraph,
    quote: defaultBlockSpecs.quote,
    codeBlock: defaultBlockSpecs.codeBlock,
  },
  inlineContentSpecs: { ...defaultInlineContentSpecs, mention: mentionInlineSpec },
  styleSpecs: defaultStyleSpecs,
});
