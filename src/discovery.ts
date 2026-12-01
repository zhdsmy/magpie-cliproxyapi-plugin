import { isFableModel } from "./adapters/claude.ts";
import {
  CLOAKED_FABLE_PREFIX,
  CONNECTION_CHECK_TIMEOUT_MS,
  DISCOVERY_TIMEOUT_MS,
  MANAGEMENT_REJECTED_MESSAGE,
  MAX_LIST_BYTES,
} from "./constants.ts";
import { isObject, readJSON, within } from "./http.ts";
import { matchesModelFilter, parseModelFilter } from "./model-filter.ts";
import type { ModelEntry, PluginAuth, ProviderConfig, UsageHook } from "./types.ts";
import { managementBase, managementHeaders, managementScope, normalizeURL } from "./url.ts";

function definitionBase(id: string): string {
  return id.replace(/\[1m\]$/i, "").replace(/-\d{8}$/, "");
}

function reasoningLevels(definition: Record<string, unknown> | undefined): string[] {
  const thinking = definition && isObject(definition.thinking) ? definition.thinking : undefined;
  if (!thinking || !Array.isArray(thinking.levels)) return [];
  return [...new Set(thinking.levels
    .filter((level): level is string => typeof level === "string")
    .map(level => level.trim())
    .filter(Boolean))];
}

// Management 401/403 counts toward CPA's per-IP ban (5 failures, 30 minutes), so discovery
// shares the usage hook's rejection breaker instead of retrying a rejected key on every refresh.
async function modelDefinitions(
  auth: PluginAuth,
  blocked: Map<string, string>,
  channel: string,
  callerSignal?: AbortSignal,
): Promise<Map<string, Record<string, unknown>>> {
  const metadata = auth?.metadata;
  if (typeof metadata?.managementKey !== "string" || !metadata.managementKey) return new Map();
  const managementKey = metadata.managementKey;
  try {
    const base = managementBase(metadata);
    const scope = managementScope(base, managementKey);
    if (blocked.has(scope)) return new Map();
    const timeoutSignal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(base + "/routing/model-definitions/" + channel, {
      headers: managementHeaders(managementKey),
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        blocked.set(scope, MANAGEMENT_REJECTED_MESSAGE);
      }
      await response.body?.cancel();
      return new Map();
    }
    const payload = await readJSON(response, MAX_LIST_BYTES);
    if (!isObject(payload) || !Array.isArray(payload.models)) return new Map();
    const definitions = new Map<string, Record<string, unknown>>();
    for (const definition of payload.models) {
      if (!isObject(definition) || typeof definition.id !== "string" || !definition.id.trim()) continue;
      definitions.set(definition.id, definition);
    }
    return definitions;
  } catch {
    return new Map();
  }
}

function applyReasoning(
  model: ModelEntry,
  definition: Record<string, unknown> | undefined,
  configured: Partial<ModelEntry> | undefined,
): ModelEntry {
  const levels = reasoningLevels(definition);
  if (!levels.length) return model;
  if (!Object.hasOwn(configured ?? {}, "variants")) {
    model.variants = Object.fromEntries(levels.map(level => [level, {}]));
  }
  if (!Object.hasOwn(configured?.capabilities ?? {}, "reasoning")) {
    model.capabilities = { ...model.capabilities, reasoning: true };
  }
  return model;
}

function errorName(value: unknown): unknown {
  return isObject(value) ? value.name : undefined;
}

function isExpiredError(value: unknown): boolean {
  return isObject(value) && value.signIn === "expired";
}

export async function checkBusinessConnection(baseURL: string, key: string): Promise<string | undefined> {
  const signal = AbortSignal.timeout(CONNECTION_CHECK_TIMEOUT_MS);
  try {
    const response = await within(fetch(baseURL + "/v1/models", {
      method: "GET",
      headers: { Authorization: "Bearer " + key },
      signal,
      redirect: "error",
    }), signal);
    try { await response.body?.cancel(); } catch {}
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 401 || response.status === 403) {
      return "Business API key rejected by CPA (HTTP " + response.status + ")";
    }
    return "CPA business endpoint returned HTTP " + response.status;
  } catch (error) {
    if (errorName(error) === "TimeoutError" || errorName(signal.reason) === "TimeoutError") {
      return "Timed out connecting to CPA business endpoint";
    }
    return "Failed to connect to CPA business endpoint; check URL and network";
  }
}

export async function discoverModels(
  provider: ProviderConfig | undefined,
  { auth, signal: callerSignal }: { auth?: PluginAuth; signal?: AbortSignal } = {},
  rejectedManagement: Map<string, string>,
  usage: UsageHook,
): Promise<Record<string, ModelEntry>> {
  if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key) return {};
  const apiKey = auth.key;
  const baseURL = normalizeURL(auth.metadata?.baseURL);
  const definitionsPromise = modelDefinitions(auth, rejectedManagement, "claude", callerSignal);
  const codexDefinitionsPromise = modelDefinitions(auth, rejectedManagement, "codex", callerSignal);
  const timeoutSignal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

  const fetchModels = async (headers: Record<string, string>): Promise<unknown[]> => {
    const response = await fetch(baseURL + "/v1/models", { headers, signal, redirect: "error" });
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      const error: Error & { signIn?: "expired" } = new Error("CPA model discovery failed (HTTP " + response.status + ")");
      if (response.status === 401 || response.status === 403) error.signIn = "expired";
      throw error;
    }
    const payload = await readJSON(response, MAX_LIST_BYTES);
    if (!isObject(payload) || !Array.isArray(payload.data)) {
      throw new Error("Invalid CPA model list");
    }
    return payload.data;
  };

  // OpenAI lists original IDs; Anthropic supplies display names but may cloak non-Claude IDs.
  const [lists, definitions, codexDefinitions] = await Promise.all([
    Promise.allSettled([
      fetchModels({ Authorization: "Bearer " + apiKey }),
      fetchModels({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" }),
    ]),
    definitionsPromise,
    codexDefinitionsPromise,
  ]);

  const expiredFailure = lists.find(
    (result): result is PromiseRejectedResult => result.status === "rejected" && isExpiredError(result.reason),
  );
  if (expiredFailure) throw expiredFailure.reason;
  if (lists[0].status === "rejected") throw lists[0].reason;

  const rows = lists[0].value;
  const namedRows = lists[1].status === "fulfilled" ? lists[1].value : [];
  const names = new Map<string, unknown>();
  for (const row of namedRows) {
    if (isObject(row) && typeof row.id === "string") names.set(row.id, row.display_name);
  }

  const parsedFilter = parseModelFilter(auth.metadata?.modelFilter);
  const modelFilter = parsedFilter.include.length || parsedFilter.exclude.length ? parsedFilter : undefined;
  const models: Record<string, ModelEntry> = {};
  for (const row of rows) {
    if (!isObject(row) || typeof row.id !== "string" || !row.id.trim()) continue;
    if (row.id.startsWith(CLOAKED_FABLE_PREFIX)) continue;
    if (modelFilter && !matchesModelFilter(row.id, modelFilter)) continue;
    const configured = provider?.models?.[row.id];
    const codex = row.owned_by === "openai" && !row.id.startsWith("claude-");
    const channel = codex ? codexDefinitions : definitions;
    const definition = channel.get(row.id) ?? channel.get(definitionBase(row.id));
    const name = names.get(row.id);
    const model: ModelEntry = {
      ...configured,
      id: row.id,
      name: typeof name === "string" && name ? name : row.id,
    };
    applyReasoning(model, definition, configured);
    if (model.api) {
      const { id: _id, ...api } = model.api;
      model.api = api;
    }
    if (codex) model.api = { ...model.api, npm: "@ai-sdk/openai" };
    Object.defineProperty(models, row.id, { value: model, enumerable: true, configurable: true, writable: true });
  }
  if (Object.keys(models).some(isFableModel) && await usage.fableExcluded(auth, callerSignal)) {
    for (const id of Object.keys(models)) {
      if (isFableModel(id)) delete models[id];
    }
  }
  return models;
}
