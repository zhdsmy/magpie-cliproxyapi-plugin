import { checkBusinessConnection, discoverModels } from "./src/discovery.ts";
import { validateModelFilter } from "./src/model-filter.ts";
import type {
  AuthorizeInputs,
  AuthorizeResult,
  GetAuthFn,
  LoaderResult,
  MagpieConfig,
  PluginHooks,
  PluginMetadata,
} from "./src/types.ts";
import { normalizeURL, validateURL } from "./src/url.ts";
import { createUsage } from "./src/usage.ts";

export default async function CLIProxyAPIPlugin(): Promise<PluginHooks> {
  const rejectedManagement = new Map<string, string>();
  const usage = createUsage({ blocked: rejectedManagement });
  return {
    async config(cfg: MagpieConfig): Promise<void> {
      cfg.provider ??= {};
      cfg.provider.cpa ??= { name: "CLIProxyAPI", npm: "@ai-sdk/anthropic", models: {} };
    },
    auth: {
      provider: "cpa",
      usage,
      methods: [{
        type: "api",
        label: "CLIProxyAPI business API key",
        prompts: [
          { type: "text", key: "baseURL", message: "CPA Base URL", validate: validateURL },
          {
            type: "password",
            key: "businessKey",
            message: "Business API key",
            validate: value => typeof value === "string" && value.trim() ? undefined : "Business API key is required",
          },
          { type: "password", key: "managementKey", message: "Management key (optional, for usage)" },
          {
            type: "text",
            key: "managementURL",
            message: "Management URL (optional)",
            validate: value => validateURL(value, true),
          },
          { type: "text", key: "credential", message: "CPA credential name or auth_index (optional)" },
          {
            type: "select",
            key: "modelRouting",
            message: "Model quota routing (enable only if no config API keys, openai-compatibility or plugins serve the same models)",
            options: [{ label: "Disabled (default)", value: "disabled" }, { label: "Enabled", value: "enabled" }],
          },
          {
            type: "text",
            key: "modelFilter",
            message: "Model filter (optional, comma-separated wildcards e.g. claude-*,!*-legacy)",
            validate: validateModelFilter,
          },
          {
            type: "select",
            key: "usageMode",
            message: "Quota query mode (passive only reads CPA signals without upstream calls)",
            options: [{ label: "Auto (default)", value: "auto" }, { label: "Passive only", value: "passive-only" }],
          },
          {
            type: "select",
            key: "checkConnection",
            message: "Check business endpoint during sign-in (optional)",
            options: [{ label: "Skip (default)", value: "skip" }, { label: "Check now", value: "check" }],
          },
        ],
        async authorize(inputs?: AuthorizeInputs): Promise<AuthorizeResult> {
          try {
            const baseURL = normalizeURL(inputs?.baseURL);
            const key = inputs?.businessKey?.trim();
            if (!key) return { type: "failed", error: "Business API key is required" };
            const metadata: PluginMetadata = { baseURL, email: "cpa@" + new URL(baseURL).host };
            const managementURL = inputs?.managementURL?.trim();
            if (managementURL) metadata.managementURL = normalizeURL(managementURL);
            const managementKey = inputs?.managementKey?.trim();
            if (managementKey) metadata.managementKey = managementKey;
            const credential = inputs?.credential?.trim();
            if (credential) metadata.credential = credential;
            if (inputs?.modelRouting === "enabled") metadata.modelRouting = "enabled";
            if (typeof inputs?.modelFilter === "string") {
              const filterError = validateModelFilter(inputs.modelFilter);
              if (filterError) return { type: "failed", error: filterError };
              const modelFilter = inputs.modelFilter.trim();
              if (modelFilter) metadata.modelFilter = modelFilter;
            }
            if (inputs?.usageMode === "passive-only") metadata.usageMode = "passive-only";
            if (inputs?.checkConnection === "check") {
              const checkError = await checkBusinessConnection(baseURL, key);
              if (checkError) return { type: "failed", error: checkError };
            }
            // Return the prompted key explicitly; API account labels use metadata.email.
            return { type: "success", key, metadata };
          } catch {
            return { type: "failed", error: "Invalid CPA or management URL" };
          }
        },
      }],
      async loader(getAuth: GetAuthFn): Promise<LoaderResult> {
        const auth = await getAuth();
        if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key) return {};
        const baseURL = normalizeURL(auth.metadata?.baseURL);
        return {
          baseURL: baseURL + "/v1",
          apiKey: auth.key,
          fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
        };
      },
    },
    provider: {
      id: "cpa",
      models(provider, ctx) {
        return discoverModels(provider, ctx, rejectedManagement, usage);
      },
    },
  };
}

export const _internal = { normalizeURL, createUsage };
