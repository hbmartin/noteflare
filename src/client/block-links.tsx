import { useEffect, useRef, useState, type RefObject } from "react";
import { SideMenuExtension } from "@blocknote/core/extensions";
import { useBlockNoteEditor, useComponentsContext, useExtensionState } from "@blocknote/react";
import { BlockSideMenu } from "./block-menu";
import type { CollaborationBundle } from "./collaboration";

const COPY_EVENT = "notes:copy-block-link";
const BLOCK_SELECTOR = ".bn-block-outer[data-id]";
const cssValue = (value: string) => value.replace(/[^\w-]/gu, (char) => `\\${char.codePointAt(0)!.toString(16)} `);
function blockOptions(root: HTMLElement) {
  return [...root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)].map((element, index) => ({
    id: element.dataset.id!,
    label: `${index + 1}. ${element.querySelector(":scope > .bn-block > .bn-block-content, :scope > .bn-block > .react-renderer > .bn-block-content")?.textContent?.trim().slice(0, 60) || "Block"}`,
  }));
}

export function blockLink(pageId: string, blockId: string, href = window.location.href) {
  const url = new URL(href);
  url.search = new URLSearchParams({ page: pageId }).toString();
  url.hash = `block=${encodeURIComponent(blockId)}`;
  return url.href;
}

export function blockTarget(hash: string) {
  if (!hash.startsWith("#block=")) return null;
  try {
    const id = decodeURIComponent(hash.slice(7));
    return id && id.length <= 200 ? id : null;
  } catch {
    return null;
  }
}

const findBlock = (root: HTMLElement, id: string) =>
  [...root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)].find((element) => element.dataset.id === id);
const scrollBehavior = (): ScrollBehavior =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

export function revealBlock(root: HTMLElement, id: string) {
  const block = findBlock(root, id);
  if (!block) return false;
  for (let ancestor = block.parentElement; ancestor && ancestor !== root; ancestor = ancestor.parentElement) {
    if (!ancestor.matches(".bn-block")) continue;
    const wrapper = ancestor.querySelector<HTMLElement>(
      ":scope > .bn-block-content .bn-toggle-wrapper[data-show-children='false'], :scope > .react-renderer > .bn-block-content .bn-toggle-wrapper[data-show-children='false']",
    );
    wrapper?.querySelector<HTMLButtonElement>(".bn-toggle-button")?.click();
  }
  window.requestAnimationFrame(() => {
    if (!block.isConnected) return;
    block.scrollIntoView?.({ block: "center", behavior: scrollBehavior() });
  });
  return true;
}

/** How long a revealed block stays anchored while the content above it settles. */
const KEEP_IN_VIEW_MS = 10_000;
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * Keeps a revealed block centered while content above it settles, for example as images load during or after the
 * jump. It watches the block's distance from the top of the editor rather than the editor's height: in a column
 * layout a taller neighbouring column keeps the editor's height fixed while the block's own column grows. It stops
 * when the user scrolls or interacts, after KEEP_IN_VIEW_MS, or when the returned function is called.
 */
export function keepBlockInView(root: HTMLElement, id: string, duration = KEEP_IN_VIEW_MS) {
  const target = findBlock(root, id);
  if (typeof ResizeObserver === "undefined" || !target) return () => undefined;
  const content = root.querySelector<HTMLElement>(".bn-editor") ?? root;
  // Scrolling moves the block and the editor together, so only content above the block changes this.
  const offset = (block: HTMLElement) => block.getBoundingClientRect().top - content.getBoundingClientRect().top;
  let settled = offset(target);
  const observer = new ResizeObserver(() => {
    const block = findBlock(root, id);
    if (!block) return stop();
    const next = offset(block);
    if (Math.abs(next - settled) < 1) return;
    settled = next;
    block.scrollIntoView?.({ block: "center", behavior: scrollBehavior() });
  });
  const timer = window.setTimeout(() => stop(), duration);
  function stop() {
    observer.disconnect();
    window.clearTimeout(timer);
    for (const type of USER_SCROLL_EVENTS) window.removeEventListener(type, stop, true);
  }
  for (const type of USER_SCROLL_EVENTS) window.addEventListener(type, stop, { capture: true, passive: true });
  // Border boxes, so padding and borders that settle count as well as content.
  observer.observe(content, { box: "border-box" });
  // Blocks are listed in document order, so these are the block's ancestors and every block before it, including
  // those above it in its own column.
  for (const block of root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)) {
    if (block === target) break;
    observer.observe(block, { box: "border-box" });
  }
  return stop;
}

export function BlockLinkSideMenu() {
  const editor = useBlockNoteEditor();
  const Components = useComponentsContext()!;
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });
  const copy = () => {
    if (block) window.dispatchEvent(new CustomEvent(COPY_EVENT, { detail: block.id }));
  };
  return (
    // The menu item keeps the action on touch screens, where only the drag handle shows.
    <BlockSideMenu
      menuItems={
        <Components.Generic.Menu.Item className="bn-menu-item" onClick={copy}>
          Copy link to block
        </Components.Generic.Menu.Item>
      }
    >
      <button type="button" aria-label="Copy link to block" title="Copy link to block" onClick={copy}>
        ↗
      </button>
    </BlockSideMenu>
  );
}

export function BlockLinkControls({
  root,
  pageId,
  bundle,
  offline,
}: {
  root: RefObject<HTMLDivElement | null>;
  pageId: string;
  bundle: Pick<CollaborationBundle, "provider">;
  offline: boolean;
}) {
  const [message, setMessage] = useState("");
  const [highlight, setHighlight] = useState<string | null>(null);
  const [fallback, setFallback] = useState("");
  const [menu, setMenu] = useState<{
    id: string;
    x: number;
    y: number;
    blocks: ReturnType<typeof blockOptions>;
  } | null>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuSelect = useRef<HTMLSelectElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const menuDialog = useRef<HTMLDialogElement>(null);
  const selected = useRef<string | null>(null);
  const offlineRef = useRef(offline);
  const retryPending = useRef<(() => void) | null>(null);
  useEffect(() => {
    offlineRef.current = offline;
    retryPending.current?.();
  }, [offline]);
  useEffect(() => {
    const shell = root.current;
    if (!shell) return undefined;
    let active = true;
    let timer: number | undefined;
    let frame: number | undefined;
    let target: string | null = null;
    let release: (() => void) | undefined;
    const observer = new MutationObserver(() => scheduleAttempt());
    const attempt = () => {
      frame = undefined;
      if (!target) return;
      if (revealBlock(shell, target)) {
        release = keepBlockInView(shell, target);
        setHighlight(target);
        timer = window.setTimeout(() => {
          if (active) setHighlight(null);
        }, 2500);
        target = null;
        observer.disconnect();
        setMessage("");
      } else if (bundle.provider.synced || offlineRef.current || !navigator.onLine) {
        const disconnected = offlineRef.current || !navigator.onLine;
        setMessage(
          disconnected
            ? "This block is not in the cached copy. Reconnect to locate it."
            : "This block is no longer available.",
        );
        if (disconnected) observer.observe(shell, { childList: true, subtree: true });
        else {
          observer.disconnect();
          target = null;
        }
      } else {
        observer.observe(shell, { childList: true, subtree: true });
      }
    };
    const scheduleAttempt = () => {
      if (target && frame === undefined) frame = window.requestAnimationFrame(attempt);
    };
    const navigate = () => {
      setHighlight(null);
      release?.();
      release = undefined;
      if (timer !== undefined) window.clearTimeout(timer);
      const page = new URL(window.location.href).searchParams.get("page");
      target = page === pageId ? blockTarget(window.location.hash) : null;
      observer.disconnect();
      setMessage("");
      scheduleAttempt();
    };
    const identify = (event: Event) => {
      if (event.target instanceof Element)
        selected.current = event.target.closest<HTMLElement>(BLOCK_SELECTOR)?.dataset.id ?? selected.current;
    };
    const copyLink = async (event: Event) => {
      const id: unknown = (event as CustomEvent).detail;
      if (typeof id !== "string") return;
      const url = blockLink(pageId, id);
      setMenu(null);
      try {
        await navigator.clipboard.writeText(url);
        if (!active) return;
        setFallback("");
        setMessage("Block link copied.");
      } catch {
        if (!active) return;
        setFallback(url);
        setMessage("Copy this block link:");
      }
    };
    const copy = (event: Event) => {
      void copyLink(event);
    };
    retryPending.current = scheduleAttempt;
    shell.addEventListener("pointerdown", identify);
    shell.addEventListener("focusin", identify);
    window.addEventListener("hashchange", navigate);
    window.addEventListener("popstate", navigate);
    window.addEventListener(COPY_EVENT, copy);
    window.addEventListener("online", scheduleAttempt);
    bundle.provider.on("sync", scheduleAttempt);
    navigate();
    return () => {
      active = false;
      observer.disconnect();
      release?.();
      retryPending.current = null;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
      shell.removeEventListener("pointerdown", identify);
      shell.removeEventListener("focusin", identify);
      window.removeEventListener("hashchange", navigate);
      window.removeEventListener("popstate", navigate);
      window.removeEventListener(COPY_EVENT, copy);
      window.removeEventListener("online", scheduleAttempt);
      bundle.provider.off("sync", scheduleAttempt);
    };
  }, [bundle, pageId, root]);
  const menuOpen = Boolean(menu);
  useEffect(() => {
    if (!menuOpen) return undefined;
    menuButton.current?.focus();
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (menuTrigger.current?.contains(target) || menuDialog.current?.contains(target));
    const dismiss = (event: Event) => {
      if (!inside(event.target)) setMenu(null);
    };
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && inside(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        setMenu(null);
        menuTrigger.current?.focus();
      }
    };
    window.addEventListener("keydown", close, true);
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("focusin", dismiss, true);
    return () => {
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("focusin", dismiss, true);
    };
  }, [menuOpen]);
  return (
    <>
      {highlight && (
        <style>{`[data-block-link-document="${cssValue(pageId)}"] .bn-editor .bn-block-outer[data-id="${cssValue(highlight)}"] { outline: 2px solid var(--accent); outline-offset: 2px; }`}</style>
      )}
      <button
        type="button"
        ref={menuTrigger}
        aria-haspopup="dialog"
        onKeyDown={(event) => {
          if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
        onClick={(event) => {
          const id = selected.current ?? root.current?.querySelector<HTMLElement>(BLOCK_SELECTOR)?.dataset.id;
          if (id) {
            const bounds = event.currentTarget.getBoundingClientRect();
            setMenu({
              id,
              blocks: blockOptions(root.current!),
              x: Math.min(bounds.left, window.innerWidth - 220),
              y: Math.max(0, Math.min(bounds.bottom, window.innerHeight - 140)),
            });
          }
        }}
      >
        Block actions
      </button>
      <output aria-live="polite" aria-label="Block link status">
        {message}
      </output>
      {fallback && (
        <input aria-label="Block link" readOnly value={fallback} onFocus={(event) => event.currentTarget.select()} />
      )}
      {menu && (
        <dialog
          ref={menuDialog}
          open
          tabIndex={-1}
          aria-label="Block actions"
          className="block-link-menu"
          style={{ left: menu.x, top: menu.y }}
          onKeyDown={(event) => {
            if (
              event.key === "Tab" &&
              ((!event.shiftKey && event.target === menuSelect.current) ||
                (event.shiftKey && event.target === menuButton.current))
            ) {
              event.preventDefault();
              (event.shiftKey ? menuSelect.current : menuButton.current)?.focus();
            }
          }}
        >
          <label>
            Block to link
            <select
              ref={menuSelect}
              aria-label="Block to link"
              value={menu.id}
              onChange={(event) => {
                const id = event.currentTarget.value;
                selected.current = id;
                setMenu((current) => (current ? { ...current, id } : null));
              }}
            >
              {menu.blocks.map((block) => (
                <option key={block.id} value={block.id}>
                  {block.label}
                </option>
              ))}
            </select>
          </label>
          <div role="menu" aria-label="Block actions">
            <button
              ref={menuButton}
              role="menuitem"
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent(COPY_EVENT, { detail: menu.id }))}
            >
              Copy link to block
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
