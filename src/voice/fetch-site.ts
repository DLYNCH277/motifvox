import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { MotifvoxError } from "../errors.js";
import { htmlToText } from "../text.js";

const MAX_REDIRECTS = 3;
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 8_000;
const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.google.com",
]);

export type HostLookup = (host: string) => Promise<string[]>;

/** Fetch one public page. Redirects are checked one hop at a time so a 302 cannot land on an internal address. */
export async function fetchWebsiteText(
  url: string,
  fetchImpl: typeof fetch = fetch,
  lookupHost: HostLookup = defaultLookup,
): Promise<string> {
  let current = await assertPublicHttpUrl(url, lookupHost);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "text/html, text/plain;q=0.9",
        "user-agent": "Motifvox/0.1 (+https://github.com/DLYNCH277/motifvox)",
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS) {
        throw new MotifvoxError("website_fetch_failed", "Website fetch failed (redirect).");
      }
      current = await assertPublicHttpUrl(new URL(location, current).href, lookupHost);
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
    return parsed;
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
  return parsed;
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
