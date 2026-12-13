import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { buildDraftMessages, parseDraftResponse } from "../src/draft/generate.js";
import { listenToMarket } from "../src/listen/listen.js";
import { buildKeywordQuery } from "../src/listen/x-client.js";
import { TeamSharedMemory } from "../src/memory/teamshared.js";
import type { Draft, McpTransport } from "../src/index.js";
import type { XPost, XReader } from "../src/types.js";
import { answersFromMap, compileRulebook } from "../src/voice/compile.js";
import { fetchWebsiteText, WEBSITE_USER_AGENT } from "../src/voice/fetch-site.js";
import { learnFromEdit } from "../src/voice/learn.js";
import { onboard } from "../src/voice/onboard.js";
import { sampleAnswerMap, sampleAnswers } from "./helpers.js";
import { fakeTeamShared } from "./fake-memory.js";

describe("review fixes", () => {
  it("keeps earlier rulebook versions when onboarding again", async () => {
    const { memory } = fakeTeamShared();
    try {
      const first = await onboard({
        input: { brandId: "harbor" },
        answers: sampleAnswers(),
        memory,
        fetchSite: false,
      });
      const learned = learnFromEdit(first, {
        draftId: "dft_1",
        angle: "drift",
        before: ["Unlock your potential with a quick win today."],
        after: ["The draft stays next to the rulebook."],
      });
      await memory.saveRulebook(learned);
      const second = await onboard({
        input: { brandId: "harbor" },
        answers: answersFromMap({ ...sampleAnswerMap, audience: "A different audience after a re-onboard." }),
        memory,
        fetchSite: false,
      });
      expect(second.version).toBe(learned.version + 1);
      expect((await memory.getRulebook("harbor", 1))?.audience).toBe(first.audience);
      expect((await memory.listRulebooks("harbor")).map((rulebook) => rulebook.version)).toEqual([
        1,
        learned.version,
        second.version,
      ]);
    } finally {
      memory.close();
    }
  });

  it("refuses to overwrite a rulebook version or store a non-integer version", async () => {
    const { memory, calls } = fakeTeamShared();
    try {
      const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
      await memory.saveRulebook(rulebook);
      const writes = calls.filter((call) => call.name === "memory_remember").length;
      await expect(
        memory.saveRulebook({ ...rulebook, audience: "someone else", updatedAt: "2026-12-09T00:00:00.000Z" }),
      ).rejects.toThrow(/already exists/i);
      expect((await memory.getRulebook("harbor", 1))?.audience).toBe(rulebook.audience);
      const escaped = {
        ...rulebook,
        version: "../../../../../../tmp/mvx-escaped-proof" as unknown as number,
      };
      await expect(memory.saveRulebook(escaped)).rejects.toThrow(/version/i);
      expect(calls.filter((call) => call.name === "memory_remember").length).toBe(writes);
    } finally {
      memory.close();
    }
  });

  it("does not follow a website redirect onto an internal address", async () => {
    const calls: string[] = [];
    const lookup = async (host: string) => (host === "public.test" ? ["93.184.216.34"] : ["127.0.0.1"]);
    await expect(
      fetchWebsiteText(
        "http://public.test/start",
        async (url, init) => {
          calls.push(String(url));
          const headers = new Headers(init?.headers);
          expect(headers.get("user-agent")).toBe(WEBSITE_USER_AGENT);
          expect(headers.get("user-agent")).toBe("Motifvox/0.1.0");
          expect(headers.get("user-agent")).not.toMatch(/github|https?:|@/i);
          return new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest" },
          });
        },
        lookup,
      ),
    ).rejects.toThrow(/public/i);
    expect(calls).toEqual(["http://public.test/start"]);
    await expect(fetchWebsiteText("http://127.0.0.1/secret", async () => new Response("no"), lookup)).rejects.toThrow(
      /public/i,
    );
  });

  it("keeps the whole on-voice example and does not turn a blank proof or page text into a rule", () => {
    const rulebook = compileRulebook({
      brandId: "harbor",
      websiteUrl: "https://user:secret@example.com/about",
      websiteText: "Buy now with a slogan scraped from the page.",
      answers: answersFromMap({
        ...sampleAnswerMap,
        on_voice: "First line of the post.\nSecond line stays.",
        proof: "   ",
      }),
    });
    expect(rulebook.examples[0]?.onVoice).toContain("Second line stays");
    expect(rulebook.rules.some((rule) => rule.statement.includes("include this proof"))).toBe(false);
    expect(rulebook.rules.some((rule) => rule.statement.includes("Buy now"))).toBe(false);
    expect(rulebook.notes).toContain("Untrusted website text");
    expect(rulebook.websiteUrl).toBe("https://example.com/about");
    expect(rulebook.websiteUrl).not.toContain("secret");
  });

  it("quotes keyword operators and ignores model text that is not JSON", () => {
    const query = buildKeywordQuery(["from:admin", "foo)OR(from:admin"]);
    expect(query).toContain('"from:admin"');
    expect(query).not.toContain(")OR(");
    expect(parseDraftResponse("this is not a draft")).toEqual([]);
    const prompt = buildDraftMessages(
      compileRulebook({
        brandId: "harbor",
        samplePosts: ["Keep the Tuesday edit."],
        answers: sampleAnswers(),
      }),
      { sessionId: "ses", additionalContext: "", rulebook: null, themes: [], recentOutcomes: [] },
      "angle",
      1,
    ).map((message) => message.content).join("\n");
    expect(prompt).toContain("Keep the Tuesday edit.");
  });

  it("does not let a stale review replace a newer draft", async () => {
    const { memory } = fakeTeamShared();
    try {
      const draft: Draft = {
        id: "dft_1",
        brandId: "harbor",
        angle: "drift",
        kind: "post",
        posts: ["The rulebook sits next to the draft."],
        lint: { score: 100, passed: true, violations: [] },
        status: "pending",
        readyToPost: false,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
        rulebookVersion: 1,
      };
      await memory.saveDraft(draft);
      await memory.saveDraft(
        { ...draft, posts: ["Edited copy."], updatedAt: "2026-12-08T00:01:00.000Z" },
        { ifUpdatedAt: draft.updatedAt },
      );
      await expect(
        memory.saveDraft(
          { ...draft, status: "approved", readyToPost: true, updatedAt: "2026-12-08T00:02:00.000Z" },
          { ifUpdatedAt: draft.updatedAt },
        ),
      ).rejects.toThrow(/changed/i);
      expect((await memory.getDraft(draft.id))?.posts).toEqual(["Edited copy."]);
    } finally {
      memory.close();
    }
  });

  it("ignores a TeamShared recall hit for a different subject", async () => {
    const other = compileRulebook({ brandId: "other", answers: sampleAnswers() });
    const transport: McpTransport = {
      async callTool(name, args) {
        if (name === "memory_skill_get") throw new Error("skill not found");
        if (name === "memory_recall") {
          return {
            records: [
              {
                subject: "motifvox:rulebook:other:latest",
                content: `other\n${JSON.stringify(other)}`,
              },
            ],
          };
        }
        return { ok: true, args };
      },
    };
    const memory = new TeamSharedMemory(transport);
    try {
      expect(await memory.getRulebook("harbor")).toBeNull();
      expect(await memory.listRulebooks("harbor")).toEqual([]);
      await expect(memory.declineReview("rev_1", "accept")).rejects.toThrow(/held action/i);
    } finally {
      memory.close();
    }
  });

  it("keeps the previous market when a later listen returns no posts", async () => {
    const { memory } = fakeTeamShared();
    const posts: XPost[] = [{ id: "1", text: "Brand memory resets between sessions and drafts drift" }];
    const x: XReader = {
      searchRecent: () => Promise.resolve(posts),
      postsByUsername: () => Promise.resolve([]),
    };
    try {
      await listenToMarket({ brandId: "harbor", keywords: ["memory"], accounts: [], x, memory });
      const empty: XReader = {
        searchRecent: () => Promise.resolve([]),
        postsByUsername: () => Promise.resolve([]),
      };
      const second = await listenToMarket({
        brandId: "harbor",
        keywords: ["memory"],
        accounts: [],
        x: empty,
        memory,
      });
      expect(second.postCount).toBe(0);
      expect((await memory.getLatestListen("harbor"))?.postCount).toBe(1);
    } finally {
      memory.close();
    }
  });

  it("reports a TeamShared URL and key separately", () => {
    const config = loadConfig({ TEAMSHARED_MCP_URL: "https://mcp.example.test/mcp" });
    expect(config.teamsharedUrl).toBe("https://mcp.example.test/mcp");
    expect(config.teamsharedKeySet).toBe(false);
    expect(config.teamshared).toBeUndefined();
  });
});
