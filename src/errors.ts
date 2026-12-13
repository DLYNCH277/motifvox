export class MotifvoxError extends Error {
  readonly code: string;
  /** TeamShared's own code, when the connection wrapped the tool error. */
  readonly serverCode?: string;

  constructor(code: string, message: string, options?: { cause?: unknown; serverCode?: string }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MotifvoxError";
    this.code = code;
    if (options?.serverCode) this.serverCode = options.serverCode;
  }
}

export function assertRulebookVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new MotifvoxError("invalid_version", "Rulebook version must be a positive integer.");
  }
}

export function assertBrandId(brandId: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(brandId)) {
    throw new MotifvoxError(
      "invalid_brand",
      `Invalid brand id "${brandId}". Use 1-64 characters: lowercase letters, numbers, hyphens, or underscores, starting with a letter or number.`,
    );
  }
}
