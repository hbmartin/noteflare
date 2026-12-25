/** Every bot scope the integration requests. Installation OAuth and the app manifest share this list. */
export const SLACK_BOT_SCOPES = [
  "commands",
  "chat:write",
  "links:read",
  "links:write",
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
  "users:read",
  "reactions:read",
  "files:write",
] as const;

/** Slack rejects `localhost` and bare hostnames, so local installations omit link previews. */
function unfurlDomains(origin: URL) {
  return origin.hostname.includes(".") && !/^[\d.]+$/.test(origin.hostname) ? [origin.hostname] : [];
}

/** The Slack app configuration for one installation. Slack accepts exactly one origin for each request URL. */
export function slackAppManifest(baseUrl: string) {
  const base = new URL(baseUrl);
  const origin = base.origin;
  const domains = unfurlDomains(base);
  return {
    display_information: {
      name: "NoteFlare",
      description: "Capture messages, manage tasks, search notes, and follow team discussions.",
      background_color: "#5452a8",
    },
    features: {
      app_home: {
        home_tab_enabled: true,
        // Slack rejects personal notifications with `messages_tab_disabled` while this tab is off.
        // Read-only keeps members from typing messages that NoteFlare never reads.
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: true,
      },
      bot_user: { display_name: "NoteFlare", always_online: false },
      slash_commands: [
        {
          command: "/notes",
          url: `${origin}/api/slack/commands`,
          description: "Search notes, create pages, or manage tasks",
          usage_hint: "<query> | new | task | tasks | task-list | link",
          should_escape: false,
        },
      ],
      shortcuts: [
        {
          name: "Save to Notes",
          type: "message",
          callback_id: "noteflare_save_to_notes",
          description: "Save this message to NoteFlare",
        },
        {
          name: "New page from thread",
          type: "message",
          callback_id: "noteflare_new_page_from_thread",
          description: "Create a NoteFlare page from this thread",
        },
      ],
      // Slack sends link_shared only for registered domains.
      ...(domains.length ? { unfurl_domains: domains } : {}),
      rich_previews: {
        is_active: true,
        entity_types: ["slack#/entities/task", "slack#/entities/content_item"],
      },
    },
    oauth_config: {
      redirect_urls: [`${origin}/api/slack/oauth/callback`, `${origin}/api/auth/callback/slack`],
      scopes: { bot: [...SLACK_BOT_SCOPES] },
    },
    settings: {
      event_subscriptions: {
        request_url: `${origin}/api/slack/events`,
        bot_events: [
          "link_shared",
          "message.channels",
          "message.groups",
          "app_home_opened",
          "entity_details_requested",
          "entity_comments_requested",
        ],
      },
      interactivity: {
        is_enabled: true,
        request_url: `${origin}/api/slack/interactions`,
        message_menu_options_url: `${origin}/api/slack/interactions`,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: true,
    },
  };
}

type Yaml = string | number | boolean | readonly Yaml[] | { readonly [key: string]: Yaml };

function yamlLines(value: Yaml, indent: string): string[] {
  if (Array.isArray(value))
    return (value as readonly Yaml[]).flatMap((item) => {
      const [first = "", ...rest] = typeof item === "object" ? yamlLines(item, "") : [JSON.stringify(item)];
      return [`${indent}- ${first}`, ...rest.map((line) => `${indent}  ${line}`)];
    });
  return Object.entries(value).flatMap(([key, child]: [string, Yaml]) =>
    typeof child === "object"
      ? [`${indent}${key}:`, ...yamlLines(child, `${indent}  `)]
      : [`${indent}${key}: ${JSON.stringify(child)}`],
  );
}

/** Slack's manifest editor accepts YAML. Quoted JSON scalars are valid YAML, so no value needs special casing. */
export function slackAppManifestYaml(baseUrl: string) {
  return `${yamlLines(slackAppManifest(baseUrl), "").join("\n")}\n`;
}
