import {
  BlockNoteSchema,
  createCodeBlockSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
  type BlockSpec,
  type Extension,
} from "@blocknote/core";
import { Menu } from "@mantine/core";
import { createReactInlineContentSpec } from "@blocknote/react";
import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { mentionInlineConfig } from "../shared/mention-spec";
import { dateMentionInlineConfig } from "../shared/date-mention-spec";
import { dateMentionFromProps, dateMentionWireProps, formatDateMention } from "../shared/date-mentions";
import { coreBlockSpecs, inlineMathSpec } from "./editor-blocks";
import { DateMentionChip } from "./DateMentionChip";
import { featureBlockSpecs, featureInlineSpecs } from "./editor-feature-blocks";
import { PAGE_NAVIGATE_EVENT } from "./page-links";
import { cancelPagePrefetch, schedulePagePrefetch } from "./page-prefetch";
import { useMentionPreview } from "./mention-preview";
import { useNearViewport } from "./near-viewport";

export { PAGE_NAVIGATE_EVENT };
export { clearPagePreview, invalidateAllPagePreviews, invalidatePagePreview } from "./mention-preview";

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
  keyboard,
  setKeyboard,
  cancelClose,
  delayClose,
}: {
  label: string;
  display: MentionDisplay;
  open: boolean;
  setOpen: (open: boolean) => void;
  onChange: (display: MentionDisplay) => void;
  keyboard: RefObject<boolean>;
  setKeyboard: (keyboard: boolean) => void;
  cancelClose: () => void;
  delayClose: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const dropdown = useRef<HTMLDivElement>(null);
  const focusDropdown = useCallback(
    (element: HTMLDivElement | null) => {
      dropdown.current = element;
      if (element && keyboard.current) {
        element.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus({ preventScroll: true });
      }
    },
    [keyboard],
  );
  const returnFocus = () => trigger.current?.focus({ preventScroll: true });
  const dismiss = () => {
    returnFocus();
    setOpen(false);
  };
  return (
    <span className="mention-options" data-open={open || undefined}>
      <Menu
        opened={open}
        onChange={setOpen}
        position="bottom-end"
        offset={4}
        width={182}
        middlewares={{ shift: { padding: 8 }, flip: { padding: 8 } }}
        floatingStrategy="fixed"
        withinPortal
        zIndex={31}
        trapFocus={false}
        returnFocus={false}
        closeOnEscape={false}
        clickOutsideEvents={["mousedown", "touchstart"]}
        transitionProps={{ duration: 0 }}
        withInitialFocusPlaceholder={false}
      >
        <Menu.Target>
          <button
            ref={trigger}
            type="button"
            className="mention-options-toggle"
            aria-label={`Display options for ${label}`}
            onClick={(event) => {
              cancelClose();
              setKeyboard(event.detail === 0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && open) {
                event.stopPropagation();
                dismiss();
              }
              if (event.key !== "ArrowDown") return;
              event.preventDefault();
              event.stopPropagation();
              setKeyboard(true);
              cancelClose();
              if (open) {
                dropdown.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus();
              } else setOpen(true);
            }}
          >
            …
          </button>
        </Menu.Target>
        <Menu.Dropdown
          ref={focusDropdown}
          className="mention-options-menu"
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") cancelClose();
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== "touch") delayClose();
          }}
          onBlur={(event) => {
            if (
              event.relatedTarget &&
              !event.currentTarget.contains(event.relatedTarget) &&
              event.relatedTarget !== trigger.current
            )
              setOpen(false);
          }}
          onKeyDown={(event) => {
            setKeyboard(true);
            cancelClose();
            if (event.key === "Escape" || event.key === "Tab") {
              event.stopPropagation();
              if (event.key === "Escape") event.preventDefault();
              // Let native Tab navigation resume from the editor's trigger.
              dismiss();
            }
          }}
        >
          <Menu.RadioGroup
            value={display}
            onChange={(value) => {
              if (value === "inline" || value === "card") onChange(value);
            }}
          >
            {MENTION_DISPLAYS.map((option) => (
              <Menu.RadioItem
                key={option.value}
                value={option.value}
                closeMenuOnClick
                onPointerDown={() => setKeyboard(false)}
                onClick={returnFocus}
              >
                {option.label}
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
        </Menu.Dropdown>
      </Menu>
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
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuTimer = useRef<number | undefined>(undefined);
  const menuKeyboard = useRef(false);
  const wrapper = useRef<HTMLElement | null>(null);
  const card = entityType === "page" && display === "card";
  const viewport = useNearViewport();
  const viewportRef = viewport.ref;
  const ref = useCallback(
    (element: HTMLElement | null) => {
      contentRef(element);
      wrapper.current = element;
      if (card) viewportRef(element);
    },
    [card, contentRef, viewportRef],
  );
  const intent = entityType === "page" && (hovered || focused);
  const eligible = intent || (card && viewport.ready);
  const { preview, status, retry } = useMentionPreview(entityId, eligible, intent);
  const kind = preview?.page.kind;
  useEffect(() => {
    if (!intent || !kind) return undefined;
    schedulePagePrefetch(entityId, kind);
    return cancelPagePrefetch;
  }, [entityId, intent, kind]);
  useEffect(() => () => window.clearTimeout(menuTimer.current), []);

  const cancelMenuClose = () => window.clearTimeout(menuTimer.current);
  const changeMenuOpen = (open: boolean) => {
    // React treats the portal as a child. The DOM hover check tells us whether the pointer is back on the chip.
    if (!open && !wrapper.current?.matches(":hover")) setHovered(false);
    setMenuOpen(open);
  };
  const delayMenuClose = () => {
    if (!menuOpen || menuKeyboard.current) return;
    cancelMenuClose();
    menuTimer.current = window.setTimeout(() => changeMenuOpen(false), 150);
  };
  const hoverEvents = {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== "mouse" && !(event.pointerType === "pen" && event.buttons === 0)) return;
      cancelMenuClose();
      setHovered(true);
      retry();
    },
    onPointerLeave: (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      setHovered(false);
      delayMenuClose();
    },
    onPointerDownCapture: (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        cancelMenuClose();
        setHovered(false);
      }
    },
  };
  const focus = () => {
    setFocused(true);
    retry();
  };
  const navigate = () => window.dispatchEvent(new CustomEvent(PAGE_NAVIGATE_EVENT, { detail: entityId }));
  const menu = onDisplayChange && (
    <MentionDisplayMenu
      label={label}
      display={display}
      open={menuOpen}
      setOpen={changeMenuOpen}
      onChange={onDisplayChange}
      keyboard={menuKeyboard}
      setKeyboard={(keyboard) => {
        menuKeyboard.current = keyboard;
      }}
      cancelClose={cancelMenuClose}
      delayClose={delayMenuClose}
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
      <span ref={ref} className="mention-wrap mention-card-wrap" {...hoverEvents}>
        <button
          type="button"
          className="mention-card"
          onFocus={focus}
          onBlur={() => setFocused(false)}
          onClick={navigate}
        >
          <span className="mention-card-icon" aria-hidden="true">
            {preview?.page.icon ?? "□"}
          </span>
          <span className="mention-card-body">
            <strong>{preview?.page.title || label}</strong>
            <span>
              {eligible
                ? preview
                  ? preview.excerpt || "No preview yet."
                  : status === "loading"
                    ? "Loading preview…"
                    : "Preview unavailable."
                : null}
            </span>
          </span>
        </button>
        {menu}
      </span>
    );
  }

  return (
    <span ref={ref} className="mention-wrap" {...hoverEvents}>
      <button
        type="button"
        className="mention-chip mention-page"
        onFocus={focus}
        onBlur={() => setFocused(false)}
        onClick={navigate}
      >
        @{label}
      </button>
      {menu}
      {intent && !menuOpen && (
        <span className="mention-preview" role="tooltip">
          {preview ? (
            <>
              <strong>
                {preview.page.icon ?? "□"} {preview.page.title}
              </strong>
              <span>{preview.excerpt || "No preview yet."}</span>
            </>
          ) : (
            <span>{status === "loading" ? "Loading preview…" : "Preview unavailable."}</span>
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

function extendTableRowIdentity(extension: Extension): Extension {
  if (!extension.tiptapExtensions) return extension;
  return {
    ...extension,
    tiptapExtensions: extension.tiptapExtensions.map((node) =>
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

const tableExtensions = defaultBlockSpecs.table.extensions?.map((factory) =>
  typeof factory === "function"
    ? (...args: Parameters<typeof factory>) => extendTableRowIdentity(factory(...args))
    : extendTableRowIdentity(factory),
);
const tableBlock = {
  ...defaultBlockSpecs.table,
  ...(tableExtensions ? { extensions: tableExtensions } : {}),
};
// The default heading factory enables toggles. Materialize the optional prop
// in its declaration so the schema satisfies BlockNote's exact prop index type.
const heading = defaultBlockSpecs.heading;
const headingConfig = {
  ...heading.config,
  propSchema: {
    ...heading.config.propSchema,
    isToggleable: heading.config.propSchema.isToggleable ?? ({ default: false, optional: true } as const),
  },
};
const headingBlock = {
  ...heading,
  config: headingConfig,
  implementation: heading.implementation as BlockSpec<
    "heading",
    typeof headingConfig.propSchema,
    "inline"
  >["implementation"],
};
export const notesSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    heading: headingBlock,
    table: tableBlock,
    codeBlock,
    ...coreBlockSpecs,
    ...featureBlockSpecs,
  },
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
