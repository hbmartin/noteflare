// @vitest-environment jsdom
import { ComponentsContext, useComponentsContext, type ComponentProps, type Components } from "@blocknote/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commentReactionHandler,
  QUICK_REACTIONS,
  quickReactionComponents,
  QuickReactions,
  withQuickReactions,
} from "./comment-quick-reactions";

afterEach(cleanup);

function ToolbarRoot({ children }: { children?: ReactNode }) {
  return <div role="toolbar">{children}</div>;
}
function ToolbarButton(props: ComponentProps["Generic"]["Toolbar"]["Button"]) {
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.mainTooltip}
      onClick={() => props.onClick?.({} as never)}
    >
      {props.children}
    </button>
  );
}
function Picker(props: { onEmojiSelect: (emoji: { native: string }) => unknown; children?: ReactNode }) {
  return <div data-picker={Boolean(props.onEmojiSelect)}>{props.children}</div>;
}
function CommentCard(props: ComponentProps["Comments"]["Comment"]) {
  return <article>{props.actions}</article>;
}

const components = {
  Generic: { Toolbar: { Root: ToolbarRoot, Button: ToolbarButton } },
  Comments: { Comment: CommentCard },
} as unknown as Components;

// Mirrors the action toolbar BlockNote 0.55 renders for a comment the viewer may react to.
function blockNoteActions(onEmojiSelect?: (emoji: { native: string }) => unknown) {
  return (
    <ToolbarRoot>
      {onEmojiSelect && (
        <Picker onEmojiSelect={onEmojiSelect}>
          <ToolbarButton label="Add reaction" />
        </Picker>
      )}
      <ToolbarButton label="More actions" />
    </ToolbarRoot>
  );
}

describe("comment quick reactions", () => {
  it("finds the reaction handler BlockNote bound to the emoji picker", () => {
    const select = vi.fn();
    expect(commentReactionHandler(blockNoteActions(select))).toBe(select);
    expect(commentReactionHandler(blockNoteActions())).toBeNull();
    expect(commentReactionHandler(undefined)).toBeNull();
    expect(commentReactionHandler("text")).toBeNull();
  });

  it("puts one button per quick reaction before the existing actions", () => {
    const select = vi.fn(async () => undefined);
    render(<>{withQuickReactions(blockNoteActions(select), components)}</>);
    const labels = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(labels).toEqual([...QUICK_REACTIONS.map((emoji) => `React with ${emoji}`), "Add reaction", "More actions"]);

    fireEvent.click(screen.getByRole("button", { name: "React with 🎉" }));
    expect(select).toHaveBeenCalledWith({ native: "🎉" });
  });

  it("leaves the actions unchanged when the viewer cannot react", () => {
    const actions = blockNoteActions();
    expect(withQuickReactions(actions, components)).toBe(actions);
  });

  it("swallows a failed reaction because the thread store reports it", async () => {
    const select = vi.fn(async () => Promise.reject(new Error("offline")));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      render(<>{withQuickReactions(blockNoteActions(select), components)}</>);
      fireEvent.click(screen.getByRole("button", { name: "React with 👍" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(select).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("overrides only the comment card for the threads it wraps", () => {
    const select = vi.fn();
    const overridden = quickReactionComponents(components);
    expect(quickReactionComponents(components)).toBe(overridden);
    expect(overridden.Generic).toBe(components.Generic);
    expect(overridden.Comments.Comment).not.toBe(CommentCard);

    function Probe() {
      const Card = useComponentsContext()!.Comments.Comment;
      return <Card authorInfo="loading" timeString="Dec 18" edited={false} actions={blockNoteActions(select)} />;
    }
    render(
      <ComponentsContext.Provider value={components}>
        <QuickReactions>
          <Probe />
        </QuickReactions>
      </ComponentsContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "React with ✅" })).toBeTruthy();
  });

  it("renders its children unchanged outside a BlockNote view", () => {
    render(
      <QuickReactions>
        <p>Plain</p>
      </QuickReactions>,
    );
    expect(screen.getByText("Plain")).toBeTruthy();
  });
});
