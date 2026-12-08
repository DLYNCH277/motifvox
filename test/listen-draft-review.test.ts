import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ApprovalQueue } from "../src/approval/queue.js";
import { OpenAiCompatibleProvider } from "../src/draft/openai.js";
import { buildDraftMessages, generateDrafts } from "../src/draft/generate.js";
import { clusterPosts } from "../src/listen/cluster.js";
import { listenToMarket } from "../src/listen/listen.js";
import { buildKeywordQuery, XApiV2Client } from "../src/listen/x-client.js";
import { LocalSqliteMemory } from "../src/memory/local-sqlite.js";
import { recordOutcome, summarizeByAngle } from "../src/results/tracker.js";
import type { LlmCompletionRequest, LlmProvider, XPost, XReader } from "../src/types.js";
import { compileRulebook } from "../src/voice/compile.js";
import { sampleAnswers } from "./helpers.js";

class ScriptedLlm implements LlmProvider {
  readonly id = "scripted";
  readonly requests: LlmCompletionRequest[] = [];

  constructor(private readonly responses: string[]) {}

  async complete(request: LlmCompletionRequest): Promise<string> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (next === undefined) throw new Error("no scripted response");
    return next;
  }
}

class FakeX implements XReader {
  constructor(
    private readonly searched: XPost[],
    private readonly byUser: XPost[] = [],
  ) {}

  searchRecent(): Promise<XPost[]> {
    return Promise.resolve(this.searched);
  }

  postsByUsername(): Promise<XPost[]> {
    return Promise.resolve(this.byUser);
  }
}

const posts: XPost[] = [
  { id: "1", text: "Keeping brand memory consistent across posts is hard for our team" },
  { id: "2", text: "Our brand memory resets every session and the drafts drift" },
  { id: "3", text: "Pricing feels expensive for a solo team" },
  { id: "4", text: "The pricing page is confusing and expensive" },
  { id: "5", text: "I can't keep the voice consistent and it is frustrating" },
];

describe("market listening", () => {
  it("clusters themes and pain points", () => {
    const clusters = clusterPosts(posts);
    const themes = clusters.filter((cluster) => cluster.kind === "theme");
    const pains = clusters.filter((cluster) => cluster.kind === "pain");
    expect(themes.some((theme) => theme.postIds.includes("1") && theme.postIds.includes("2"))).toBe(true);
    expect(themes.some((theme) => theme.postIds.includes("3") && theme.postIds.includes("4"))).toBe(true);
    expect(pains.some((pain) => pain.postIds.includes("5"))).toBe(true);
  });

  it("builds a read-only keyword query and maps X API payloads", async () => {
    expect(buildKeywordQuery(["voice drift", "memory"])).toBe('("voice drift" OR "memory") -is:retweet');
    const calls: { url: string; method: string; authorization: string }[] = [];
    let searches = 0;
    const client = new XApiV2Client({
      bearerToken: "secret-bearer",
      baseUrl: "https://api.example.test",
      fetchImpl: async (url, init) => {
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          authorization: String((init?.headers as Record<string, string>).authorization),
        });
        if (String(url).includes("/search/recent")) {
          searches += 1;
          if (searches > 1) return new Response("nope", { status: 401 });
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "99",
                  text: "memory resets",
                  author_id: "7",
                  created_at: "2026-12-01T00:00:00.000Z",
                  public_metrics: { like_count: 3, reply_count: 1, retweet_count: 0 },
                },
              ],
              includes: { users: [{ id: "7", username: "ada" }] },
            }),
            { status: 200 },
          );
        }
        return new Response("nope", { status: 401 });
      },
    });
    const found = await client.searchRecent("memory", 10);
    expect(found[0]).toMatchObject({ id: "99", authorUsername: "ada", likeCount: 3 });
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.authorization).toBe("Bearer secret-bearer");
    expect(calls[0]?.url).toContain("/2/tweets/search/recent");
    await expect(client.searchRecent("other", 10)).rejects.toThrow(/401/);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("saves a listen snapshot", async () => {
    const memory = new LocalSqliteMemory({ filename: ":memory:" });
    try {
      const snapshot = await listenToMarket({
        brandId: "harbor",
        keywords: ["memory"],
        accounts: ["ada"],
        x: new FakeX(posts.slice(0, 2), [posts[4]!]),
        memory,
      });
      expect(snapshot.postCount).toBe(3);
      const loaded = await memory.getLatestListen("harbor");
      expect(loaded?.themes.length).toBeGreaterThan(0);
    } finally {
      memory.close();
    }
  });
});

describe("drafts, review, and results", () => {
  it("runs the loop with a scripted model and never marks a draft posted on its own", async () => {
    const memory = new LocalSqliteMemory({ filename: ":memory:" });
    try {
      const rulebook = compileRulebook({ brandId: "harbor", answers: sampleAnswers() });
      await memory.saveRulebook(rulebook);
      const snapshot = await listenToMarket({
        brandId: "harbor",
        keywords: ["memory"],
        accounts: [],
        x: new FakeX(posts),
        memory,
      });
      const llm = new ScriptedLlm([
        JSON.stringify({
          drafts: [
            { kind: "post", posts: ["Unlock your potential with a quick win today."] },
            {
              kind: "thread",
              posts: ["The rulebook sits next to the draft.", "The voice holds on the second post too."],
            },
          ],
        }),
      ]);
      const drafts = await generateDrafts({
        brandId: "harbor",
        angle: "voice drift after a long week",
        memory,
        llm,
        count: 2,
      });
      expect(drafts).toHaveLength(2);
      expect(drafts.every((draft) => draft.readyToPost === false && draft.status === "pending")).toBe(true);
      expect(drafts[0]?.lint.passed).toBe(false);
      expect(drafts[1]?.kind).toBe("thread");
      expect(drafts[1]?.lint.passed).toBe(true);

      const prompt = llm.requests[0]?.messages.map((message) => message.content).join("\n") ?? "";
      expect(prompt).toContain(rulebook.audience);
      expect(prompt).toContain("unlock");
      expect(snapshot.themes.some((theme) => prompt.includes(theme.label))).toBe(true);

      const queue = new ApprovalQueue(memory);
      const edited = await queue.edit(drafts[0]!.id, ["The draft stays next to the rulebook."]);
      expect(edited.rulebook.version).toBe(2);
      expect(edited.draft.status).toBe("pending");
      expect(edited.draft.readyToPost).toBe(false);

      const approved = await queue.approve(drafts[1]!.id, "sounds like us");
      expect(approved.status).toBe("approved");
      expect(approved.readyToPost).toBe(true);
      expect("publishedAt" in approved).toBe(false);

      const rejected = await queue.reject(edited.draft.id, "Don't say \"magic bullet\".");
      expect(rejected.draft.status).toBe("rejected");
      expect(rejected.draft.readyToPost).toBe(false);
      expect(rejected.rulebook.version).toBe(3);
      expect(rejected.rulebook.bannedPhrases.map((phrase) => phrase.toLowerCase())).toContain("magic bullet");

      const outcome = await recordOutcome(memory, {
        draftId: approved.id,
        signups: 4,
        leads: 2,
        likes: 9,
      });
      expect(outcome.angle).toBe(approved.angle);
      const summary = summarizeByAngle(await memory.listOutcomes("harbor"));
      expect(summary[0]).toMatchObject({ angle: approved.angle, signups: 4, leads: 2, likes: 9 });

      const log = await memory.listLog("harbor");
      expect(log.map((entry) => entry.action)).toEqual(["edit", "approve", "reject"]);
      expect(Object.getOwnPropertyNames(ApprovalQueue.prototype).some((name) => /publish|postToX|send/i.test(name))).toBe(false);
    } finally {
      memory.close();
    }
  });

  it("ranks signups ahead of likes", () => {
    const ranked = summarizeByAngle([
      {
        id: "a",
        brandId: "harbor",
        draftId: "d1",
        angle: "likes only",
        signups: 0,
        leads: 0,
        likes: 100,
        recordedAt: "2026-12-08T00:00:00.000Z",
      },
      {
        id: "b",
        brandId: "harbor",
        draftId: "d2",
        angle: "signups",
        signups: 1,
        leads: 0,
        likes: 0,
        recordedAt: "2026-12-08T00:00:00.000Z",
      },
    ]);
    expect(ranked.map((row) => row.angle)).toEqual(["signups", "likes only"]);
  });

  it("refuses to draft before onboarding", async () => {
    const memory = new LocalSqliteMemory({ filename: ":memory:" });
    try {
      await expect(
        generateDrafts({
          brandId: "harbor",
          angle: "launch",
          memory,
          llm: new ScriptedLlm(["{}"]),
        }),
      ).rejects.toThrow(/onboard/i);
    } finally {
      memory.close();
    }
  });
});

describe("OpenAI-compatible provider", () => {
  it("reads chat completion content and does not echo the key on failure", async () => {
    const provider = new OpenAiCompatibleProvider({
      apiKey: "sk-secret",
      baseUrl: "https://llm.example.test/v1",
      model: "test-model",
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://llm.example.test/v1/chat/completions");
        expect(init?.method).toBe("POST");
        const headers = init?.headers as Record<string, string>;
        expect(headers.authorization).toBe("Bearer sk-secret");
        expect(String(init?.body)).not.toContain("sk-secret");
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "hello" } }] }),
          { status: 200 },
        );
      },
    });
    expect(await provider.complete({ messages: [{ role: "user", content: "hi" }] })).toBe("hello");

    const failing = new OpenAiCompatibleProvider({
      apiKey: "sk-secret",
      baseUrl: "https://llm.example.test/v1",
      model: "test-model",
      fetchImpl: async () => new Response("sk-secret leaked in body", { status: 500 }),
    });
    await expect(failing.complete({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/500/);
    try {
      await failing.complete({ messages: [{ role: "user", content: "hi" }] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("sk-secret");
    }
  });
});

describe("phase 1 has no publish path", () => {
  it("keeps the X client on GET and the queue free of a publisher", () => {
    const xClient = readFileSync(new URL("../src/listen/x-client.ts", import.meta.url), "utf8");
    const queue = readFileSync(new URL("../src/approval/queue.ts", import.meta.url), "utf8");
    expect(xClient).not.toMatch(/method:\s*["']POST["']/);
    expect(xClient).not.toContain('"/2/tweets"');
    expect(queue).not.toMatch(/\bpublishDraft\b|\bautoPublish\b|\bcreateTweet\b/);
    const messages = buildDraftMessages(
      compileRulebook({ brandId: "harbor", answers: sampleAnswers() }),
      {
        sessionId: "ses",
        additionalContext: "",
        rulebook: null,
        themes: [],
        recentOutcomes: [],
      },
      "angle",
      2,
    );
    expect(messages[0]?.content).toMatch(/not published/i);
  });
});
