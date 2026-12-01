import { MODEL_FILTER_MAX_LENGTH } from "./constants.ts";
import type { ParsedModelFilter } from "./types.ts";

export function validateModelFilter(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (value.length > MODEL_FILTER_MAX_LENGTH) {
    return "Model filter must be at most " + MODEL_FILTER_MAX_LENGTH + " characters";
  }
  if (/[\x00-\x1f\x7f]/.test(value)) return "Model filter must not contain control characters";
  if (!value.trim()) return;
  for (const part of value.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "!") return "Exclusion rule after '!' must not be empty";
  }
}

export function parseModelFilter(raw: unknown): ParsedModelFilter {
  const include: string[] = [];
  const exclude: string[] = [];
  if (typeof raw !== "string" || !raw.trim()) return { include, exclude };
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith("!")) {
      const pattern = token.slice(1).trim().toLowerCase().replace(/\*+/g, "*");
      if (pattern) exclude.push(pattern);
    } else {
      include.push(token.toLowerCase().replace(/\*+/g, "*"));
    }
  }
  return { include, exclude };
}

function matchWildcard(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let star = -1;
  let match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++;
      match = ti;
    } else if (pi < pattern.length && pattern[pi] === text[ti]) {
      ti++;
      pi++;
    } else if (star !== -1) {
      pi = star + 1;
      ti = ++match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

export function matchesModelFilter(id: string, filter: ParsedModelFilter | undefined): boolean {
  if (!filter || (!filter.include.length && !filter.exclude.length)) return true;
  const lowered = id.toLowerCase();
  if (filter.exclude.some(pattern => matchWildcard(lowered, pattern))) return false;
  if (filter.include.length) return filter.include.some(pattern => matchWildcard(lowered, pattern));
  return true;
}
