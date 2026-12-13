import { MotifvoxError } from "../errors.js";
import { jsonRecord } from "../text.js";
import type { XPost, XReader } from "../types.js";

export interface XApiV2ClientOptions {
  bearerToken: string;
  fetchImpl?: typeof fetch;
  /** Defaults to https://api.x.com. Override in tests. */
  baseUrl?: string;
}

/**
 * Read-only X API v2 client. The only HTTP method it sends is GET.
 * Phase 1 has no post, like, follow, or delete call.
 */
export class XApiV2Client implements XReader {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly options: XApiV2ClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = (options.baseUrl ?? "https://api.x.com").replace(/\/$/, "");
  }

  async searchRecent(query: string, maxResults = 20): Promise<XPost[]> {
    const apiMax = clamp(maxResults, 10, 100);
    const params = new URLSearchParams({
      query,
      max_results: String(apiMax),
      "tweet.fields": "created_at,public_metrics,author_id",
      expansions: "author_id",
      "user.fields": "username",
    });
    const payload = await this.get(`/2/tweets/search/recent?${params.toString()}`);
    return mapPosts(payload).slice(0, maxResults);
  }

  async postsByUsername(username: string, maxResults = 20): Promise<XPost[]> {
    const handle = username.trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
      throw new MotifvoxError("invalid_handle", `X handle "${username}" is not a single username.`);
    }
    const userPayload = await this.get(`/2/users/by/username/${encodeURIComponent(handle)}`);
    const user = jsonRecord(jsonRecord(userPayload)?.data);
    const userId = user && typeof user.id === "string" ? user.id : undefined;
    if (!userId) {
      throw new MotifvoxError("x_api", `X user @${handle} was not found.`);
    }
    const apiMax = clamp(maxResults, 5, 100);
    const params = new URLSearchParams({
      max_results: String(apiMax),
      "tweet.fields": "created_at,public_metrics,author_id",
      exclude: "retweets",
    });
    const payload = await this.get(`/2/users/${encodeURIComponent(userId)}/tweets?${params.toString()}`);
    return mapPosts(payload).map((post) => ({
      ...post,
      authorUsername: post.authorUsername ?? handle,
    })).slice(0, maxResults);
  }

  private async get(path: string): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "GET",
      signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${this.options.bearerToken}` },
    });
    const body = await response.text();
    if (!response.ok) {
      throw new MotifvoxError("x_api", `X API request failed (${response.status}).`);
    }
    let parsed: unknown;
    try {
      parsed = body ? (JSON.parse(body) as unknown) : {};
    } catch (error) {
      throw new MotifvoxError("x_api", "X API returned a body that was not JSON.", { cause: error });
    }
    const record = jsonRecord(parsed);
    if (record?.errors && !record.data) {
      const errors = Array.isArray(record.errors) ? record.errors : [];
      const first = jsonRecord(errors[0]);
      const detail = first && typeof first.detail === "string" ? first.detail : "X API request failed.";
      throw new MotifvoxError("x_api", detail);
    }
    return parsed;
  }
}

export function buildKeywordQuery(keywords: string[]): string {
  const parts = keywords
    .map((keyword) => keyword.replace(/["()]/g, " ").replace(/\s+/g, " ").trim())
    .filter((keyword) => keyword.length > 0)
    .map((keyword) => `"${keyword}"`);
  if (parts.length === 0) {
    throw new MotifvoxError("listen_input", "Provide at least one keyword.");
  }
  const query = `(${parts.join(" OR ")}) -is:retweet`;
  if (query.length > 512) {
    throw new MotifvoxError("listen_input", "Keyword query is longer than the X API allows (512 characters).");
  }
  return query;
}

export function mapPosts(payload: unknown): XPost[] {
  const record = jsonRecord(payload);
  if (!record || !("data" in record) || !Array.isArray(record.data)) {
    throw new MotifvoxError(
      "x_api",
      "X API returned no data array. Motifvox did not treat that body as zero posts.",
    );
  }
  const includes = jsonRecord(record.includes);
  const users = new Map<string, string>();
  if (includes && Array.isArray(includes.users)) {
    for (const user of includes.users) {
      const row = jsonRecord(user);
      if (row && typeof row.id === "string" && typeof row.username === "string") {
        users.set(row.id, row.username);
      }
    }
  }
  return record.data.flatMap((item) => {
    const row = jsonRecord(item);
    if (!row || typeof row.id !== "string" || typeof row.text !== "string") return [];
    const metrics = jsonRecord(row.public_metrics);
    const authorId = typeof row.author_id === "string" ? row.author_id : undefined;
    const authorUsername = authorId ? users.get(authorId) : undefined;
    return [
      {
        id: row.id,
        text: row.text,
        ...(authorId ? { authorId } : {}),
        ...(authorUsername ? { authorUsername } : {}),
        ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}),
        ...(metrics && typeof metrics.like_count === "number" ? { likeCount: metrics.like_count } : {}),
        ...(metrics && typeof metrics.reply_count === "number" ? { replyCount: metrics.reply_count } : {}),
        ...(metrics && typeof metrics.retweet_count === "number" ? { repostCount: metrics.retweet_count } : {}),
      },
    ];
  });
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
