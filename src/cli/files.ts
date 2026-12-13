import { readFileSync } from "node:fs";

import { MotifvoxError } from "../errors.js";
import { jsonRecord } from "../text.js";
import type { InterviewAnswer } from "../types.js";
import { answersFromMap } from "../voice/compile.js";

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}

export function parseAnswersFile(text: string): InterviewAnswer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new MotifvoxError("invalid_answers", "Answers file is not valid JSON.", { cause: error });
  }
  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) => {
      const row = jsonRecord(item);
      if (!row || typeof row.questionId !== "string" || typeof row.answer !== "string") return [];
      return [
        {
          questionId: row.questionId,
          prompt: typeof row.prompt === "string" ? row.prompt : "",
          answer: row.answer,
        },
      ];
    });
  }
  const record = jsonRecord(parsed);
  if (!record) {
    throw new MotifvoxError("invalid_answers", "Answers file must be a JSON object keyed by question id.");
  }
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") values[key] = value;
  }
  return answersFromMap(values);
}

export function parseSamples(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch (error) {
      throw new MotifvoxError("invalid_samples", "Samples file is not valid JSON.", { cause: error });
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      throw new MotifvoxError("invalid_samples", "Samples JSON must be an array of strings.");
    }
    return parsed;
  }
  return trimmed
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

export function parseThread(text: string): string[] {
  return text
    .split(/\n---\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
