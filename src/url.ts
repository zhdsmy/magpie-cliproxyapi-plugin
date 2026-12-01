import { createHash } from "node:crypto";
import { DEFAULT_MANAGEMENT_PATH } from "./constants.ts";

export function normalizeURL(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("A CPA URL is required");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter an absolute HTTP or HTTPS URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname ||
      url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
    throw new Error("Use HTTP or HTTPS without credentials, query or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return url.href.replace(/\/+$/, "");
}

export function validateURL(value: string | undefined, optional = false): string | undefined {
  if (optional && !value?.trim()) return;
  try {
    normalizeURL(value);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function managementBase(metadata: { baseURL?: unknown; managementURL?: unknown }): string {
  return metadata.managementURL
    ? normalizeURL(metadata.managementURL)
    : normalizeURL(metadata.baseURL) + DEFAULT_MANAGEMENT_PATH;
}

export function managementHeaders(managementKey: string): Record<string, string> {
  return { Authorization: "Bearer " + managementKey, "Content-Type": "application/json" };
}

export function managementScope(base: string, managementKey: string): string {
  return base + "|" + createHash("sha256").update(managementKey).digest("hex").slice(0, 12);
}
