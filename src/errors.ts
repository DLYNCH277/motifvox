export class MotifvoxError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MotifvoxError";
    this.code = code;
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
