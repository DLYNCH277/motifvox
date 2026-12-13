import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

import { MotifvoxError } from "../errors.js";
import { htmlToText } from "../text.js";

/** Sent with website fetches. No account, handle, or link. */
export const WEBSITE_USER_AGENT = "Motifvox/0.1.0";

const MAX_REDIRECTS = 3;
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 8_000;
const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.google.com",
]);

function websiteHeaders(host?: string): Record<string, string> {
  return {
    ...(host ? { host } : {}),
    accept: "text/html, text/plain;q=0.9",
    "user-agent": WEBSITE_USER_AGENT,
  };
}

export type HostLookup = (host: string) => Promise<string[]>;

/** Opens the already-checked addresses. Tests can replace this to prove the pin without a socket. */
export type PinnedConnect = (target: URL, addresses: string[]) => Promise<Response>;

/** Fetch one public page. Redirects are checked one hop at a time so a 302 cannot land on an internal address. */
export async function fetchWebsiteText(
  url: string,
  fetchImpl: typeof fetch = fetch,
  lookupHost: HostLookup = defaultLookup,
  connect: PinnedConnect = pinnedGet,
): Promise<string> {
  let current = await resolvePublic(url, lookupHost);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response =
      fetchImpl === fetch
        ? await connect(current.url, current.addresses)
        : await fetchImpl(current.url, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: websiteHeaders(),
          });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) {
        throw new MotifvoxError("website_fetch_failed", "Website fetch failed (redirect).");
      }
      current = await resolvePublic(new URL(location, current.url).href, lookupHost);
      continue;
    }
    if (!response.ok) {
      throw new MotifvoxError("website_fetch_failed", `Website fetch failed (${response.status}).`);
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      throw new MotifvoxError("website_fetch_failed", "Website response is too large.");
    }
    const body = await response.text();
    if (body.length > MAX_BYTES) {
      throw new MotifvoxError("website_fetch_failed", "Website response is too large.");
    }
    return htmlToText(body).slice(0, 8000);
  }
  throw new MotifvoxError("website_fetch_failed", "Website fetch failed (redirect).");
}

export function stripUrlUserinfo(url: string): string {
  const parsed = parseHttpUrl(url);
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

export async function assertPublicHttpUrl(url: string, lookupHost: HostLookup = defaultLookup): Promise<URL> {
  return (await resolvePublic(url, lookupHost)).url;
}

async function resolvePublic(url: string, lookupHost: HostLookup): Promise<{ url: URL; addresses: string[] }> {
  const parsed = parseHttpUrl(url);
  parsed.username = "";
  parsed.password = "";
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new MotifvoxError("blocked_url", "Website URL must be a public http(s) address.");
  }
  if (isIP(host)) {
    if (isBlockedAddress(host)) {
      throw new MotifvoxError("blocked_url", "Website URL must be a public http(s) address.");
    }
    return { url: parsed, addresses: [host] };
  }
  let addresses: string[];
  try {
    addresses = await lookupHost(host);
  } catch (error) {
    throw new MotifvoxError("website_fetch_failed", "Website host could not be resolved.", { cause: error });
  }
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address))) {
    throw new MotifvoxError("blocked_url", "Website URL must be a public http(s) address.");
  }
  return { url: parsed, addresses };
}

/** Connects to the addresses already checked, and refuses a socket that lands somewhere else. */
export async function pinnedGet(target: URL, addresses: string[]): Promise<Response> {
  const address = addresses.find((item) => !isBlockedAddress(item));
  if (!address) {
    throw new MotifvoxError("blocked_url", "Website URL must be a public http(s) address.");
  }
  const family = isIP(address) === 6 ? 6 : 4;
  const transport = target.protocol === "https:" ? httpsRequest : httpRequest;
  const options = {
    host: address,
    servername: target.hostname,
    port: target.port || (target.protocol === "https:" ? 443 : 80),
    path: `${target.pathname}${target.search}` || "/",
    method: "GET",
    headers: websiteHeaders(target.host),
    timeout: TIMEOUT_MS,
    lookup: (_hostname: string, opts: unknown, callback?: (err: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
      const done = typeof opts === "function" ? (opts as (err: NodeJS.ErrnoException | null, address: string, family: number) => void) : callback;
      done?.(null, address, family);
    },
  } as RequestOptions;
  return await new Promise((resolve, reject) => {
    const req = transport(options, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy();
          reject(new MotifvoxError("website_fetch_failed", "Website response is too large."));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") headers.set(key, value);
          else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
        }
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0, headers }));
      });
    });
    req.on("socket", (socket) => {
      const check = (): void => {
        const remote = (socket.remoteAddress ?? "").toLowerCase().replace(/^::ffff:/, "");
        const expected = address.toLowerCase();
        if (remote && remote !== expected) {
          req.destroy(new Error("connected address did not match the pinned address"));
        }
      };
      if (socket.remoteAddress) check();
      else socket.once("connect", check);
    });
    req.on("error", (error) => {
      reject(
        error instanceof MotifvoxError
          ? error
          : new MotifvoxError("website_fetch_failed", "Website fetch failed.", { cause: error }),
      );
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new MotifvoxError("website_fetch_failed", "Website fetch failed (timeout)."));
    });
    req.end();
  });
}

export function isBlockedAddress(address: string): boolean {
  const raw = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (raw === "::1" || raw === "0:0:0:0:0:0:0:1") return true;
  if (raw.startsWith("fe80:") || raw.startsWith("fc") || raw.startsWith("fd")) return true;
  const v4 = raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
  const parts = v4.split(".");
  if (parts.length !== 4) return false;
  const numbers = parts.map((part) => Number(part));
  if (numbers.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const a = numbers[0] ?? -1;
  const b = numbers[1] ?? -1;
  if (a === 0 || a === 10 || a === 127 || a === 255) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MotifvoxError("invalid_url", `Website URL is not valid: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MotifvoxError("invalid_url", "Website URL must be http or https.");
  }
  return parsed;
}

async function defaultLookup(host: string): Promise<string[]> {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
}
