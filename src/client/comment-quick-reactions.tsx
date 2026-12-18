import { ComponentsContext, useComponentsContext, type ComponentProps, type Components } from "@blocknote/react";
import { Children, cloneElement, isValidElement, type ReactNode } from "react";

/** One-click reactions shown before BlockNote's full emoji picker on each comment. */
export const QUICK_REACTIONS = ["👍", "❤️", "😄", "🎉", "👀", "✅"] as const;

export type EmojiSelect = (emoji: { native: string }) => unknown;
type CommentCardProps = ComponentProps["Comments"]["Comment"];

/**
 * BlockNote binds each comment's reaction handler to the emoji picker in that comment's action toolbar and
 * renders the picker only when the viewer may react. Reusing that handler keeps BlockNote's add-or-remove
 * decision and permission checks, and hides the quick reactions whenever the picker is hidden.
 */
export function commentReactionHandler(actions: ReactNode): EmojiSelect | null {
  if (!isValidElement<{ children?: ReactNode }>(actions)) return null;
  for (const child of Children.toArray(actions.props.children)) {
    if (isValidElement<{ onEmojiSelect?: unknown }>(child) && typeof child.props.onEmojiSelect === "function") {
      return child.props.onEmojiSelect as EmojiSelect;
    }
  }
  return null;
}

/** Prepends the quick reactions to a comment's action toolbar, or returns it unchanged without a picker. */
export function withQuickReactions(actions: ReactNode, components: Components): ReactNode {
  const select = commentReactionHandler(actions);
  if (!select || !isValidElement<{ children?: ReactNode }>(actions)) return actions;
  const Button = components.Generic.Toolbar.Button;
  const buttons = QUICK_REACTIONS.map((emoji) => (
    <Button
      key={`quick-reaction-${emoji}`}
      className="notes-quick-reaction"
      label={`React with ${emoji}`}
      mainTooltip={`React with ${emoji}`}
      variant="compact"
      // The thread store reports failures in the comments panel, so the rejected promise needs no handler here.
      onClick={() => void Promise.resolve(select({ native: emoji })).catch(() => undefined)}
    >
      <span aria-hidden="true">{emoji}</span>
    </Button>
  ));
  return cloneElement(actions, undefined, ...buttons, ...Children.toArray(actions.props.children));
}

const overrides = new WeakMap<Components, Components>();

/** Returns BlockNote's components with a comment card that adds quick reactions, cached per original set. */
export function quickReactionComponents(components: Components): Components {
  const cached = overrides.get(components);
  if (cached) return cached;
  const CommentCard = components.Comments.Comment;
  const QuickReactionComment = (props: CommentCardProps) => (
    <CommentCard {...props} actions={withQuickReactions(props.actions, components)} />
  );
  const result = { ...components, Comments: { ...components.Comments, Comment: QuickReactionComment } };
  overrides.set(components, result);
  return result;
}

/** Supplies BlockNote's comment card with quick reactions for every thread rendered inside it. */
export function QuickReactions({ children }: { children: ReactNode }) {
  const components = useComponentsContext();
  if (!components) return children;
  return (
    <ComponentsContext.Provider value={quickReactionComponents(components)}>{children}</ComponentsContext.Provider>
  );
}
