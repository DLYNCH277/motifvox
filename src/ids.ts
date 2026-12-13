import { createHash, randomUUID } from "node:crypto";

export function createId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function stableId(prefix: string, parts: readonly string[]): string {
  const hash = createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);
  return `${prefix}_${hash}`;
}
