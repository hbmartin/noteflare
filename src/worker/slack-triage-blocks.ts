import { button, digestLink, digestText, plain, safeSlackText, slackDate, slackLabel } from "./slack-blocks";

export const TRIAGE_CLAIM = "noteflare_triage_claim";
export const TRIAGE_STATUS = "noteflare_triage_status";

const ANSWER_CHARACTERS = 500;

export type TriageResponse = {
  postId: string;
  revision: number;
  formTitle: string;
  url: string;
  receivedAt: number;
  /** Null when the form has no person property for claims. */
  claimedBy: string[] | null;
  /** Null when the form has no status property. */
  status: { current: string | null; options: Array<{ id: string; label: string }> } | null;
  answers: Array<{ label: string; value: string }>;
};

const shorten = (value: string, max: number) => {
  const characters = Array.from(value.trim());
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : characters.join("");
};

const choice = (option: { id: string; label: string }) => ({
  text: plain(slackLabel(option.label)),
  value: option.id,
});

/**
 * Draws one form response. Answers come from anonymous people, so they are only ever sent as literal text that
 * cannot mention anyone or hide a link.
 */
export function triageBlocks(response: TriageResponse) {
  const { claimedBy, status } = response;
  const current = status?.options.find((option) => option.id === status.current);
  const menu = status?.options.slice(0, 100) ?? [];
  const details = [
    `Received ${slackDate(response.receivedAt, "time")}`,
    ...(claimedBy
      ? [claimedBy.length ? `Claimed by ${digestText(claimedBy.join(", "), 200)}` : "Not claimed yet"]
      : []),
    ...(status ? [current ? `*${digestText(current.label, 75)}*` : "No status"] : []),
  ];
  const actions = [
    ...(claimedBy?.length === 0 ? [{ ...button(TRIAGE_CLAIM, "Claim", "claim"), style: "primary" }] : []),
    ...(menu.length
      ? [
          {
            type: "static_select",
            action_id: TRIAGE_STATUS,
            placeholder: plain("Set status"),
            options: menu.map(choice),
            // Slack rejects the message when the selected option is not in the menu.
            ...(current && menu.includes(current) ? { initial_option: choice(current) } : {}),
          },
        ]
      : []),
  ];
  return {
    text: safeSlackText(`New response: ${response.formTitle}`, 500),
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          verbatim: true,
          text: `*New response: ${digestLink(response.url, response.formTitle)}*`,
        },
      },
      ...(response.answers.length
        ? [
            {
              type: "rich_text",
              elements: response.answers.map((answer) => ({
                type: "rich_text_section",
                elements: [
                  { type: "text", text: `${shorten(answer.label, 200)}\n`, style: { bold: true } },
                  { type: "text", text: `${shorten(answer.value, ANSWER_CHARACTERS) || "No answer"}\n` },
                ],
              })),
            },
          ]
        : []),
      { type: "context", elements: [{ type: "mrkdwn", verbatim: true, text: details.join(" · ") }] },
      // Slack keeps showing an old menu choice unless the block changes, so its ID follows the revision.
      ...(actions.length
        ? [{ type: "actions", block_id: `${response.postId}:${response.revision}`, elements: actions }]
        : []),
    ],
  };
}
