import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SLACK_BOT_SCOPES, slackAppManifest, slackAppManifestYaml } from "./slack-manifest";

describe("Slack app manifest", () => {
  it("matches the checked-in copy", () => {
    // Regenerate with: node --experimental-strip-types -e "…slackAppManifestYaml('https://notes.example.com')"
    const checkedIn = readFileSync("slack-app-manifest.yaml", "utf8").replace(/^#.*\n/gm, "");
    expect(checkedIn).toBe(slackAppManifestYaml("https://notes.example.com"));
  });

  it("points every request at the installation and registers its link domain", () => {
    const manifest = slackAppManifest("https://wiki.example.org/anything?ignored=1");
    expect(manifest.features).toMatchObject({
      unfurl_domains: ["wiki.example.org"],
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: true },
    });
    const urls = JSON.stringify(manifest).match(/https:\/\/[^"]+/g) ?? [];
    expect(urls).toHaveLength(6);
    expect(urls.every((url) => url.startsWith("https://wiki.example.org/api/"))).toBe(true);
    expect(manifest.oauth_config.scopes.bot).toEqual([...SLACK_BOT_SCOPES]);
  });

  it.each(["http://localhost:5173", "http://127.0.0.1:8787", "http://notes"])(
    "omits the link domain Slack would reject for %s",
    (origin) => {
      expect(slackAppManifest(origin).features).not.toHaveProperty("unfurl_domains");
    },
  );

  it("quotes values that YAML would otherwise reinterpret", () => {
    const yaml = slackAppManifestYaml("https://notes.example.com");
    expect(yaml).toContain('  background_color: "#5452a8"\n');
    expect(yaml).toContain('      usage_hint: "<query> | new | task | tasks | task-list | link"\n');
    expect(yaml).toContain('    - command: "/notes"\n      url: ');
    expect(yaml).toContain("    messages_tab_enabled: true\n");
  });
});
