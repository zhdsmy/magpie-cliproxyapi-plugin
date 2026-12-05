type UsageMode = "auto" | "passive-only";

export interface PluginMetadata {
  baseURL: string;
  email: string;
  managementKey?: string;
  managementURL?: string;
  credential?: string;
  modelRouting?: "enabled";
  modelFilter?: string;
  usageMode?: UsageMode;
}

export interface PluginAuth {
  type?: unknown;
  key?: unknown;
  metadata?: Record<string, unknown>;
}

export type GetAuthFn = () => PluginAuth | undefined | Promise<PluginAuth | undefined>;

export interface AuthorizeInputs {
  baseURL?: string;
  businessKey?: string;
  managementKey?: string;
  managementURL?: string;
  credential?: string;
  modelRouting?: string;
  modelFilter?: string;
  usageMode?: string;
  checkConnection?: string;
}

export type AuthorizeResult =
  | {
      type: "success";
      key: string;
      metadata: PluginMetadata;
    }
  | {
      type: "failed";
      error: string;
    };

export interface UsageWindow {
  name: string;
  used?: number;
  span?: number;
  resetsAt?: string;
  display?: string;
  aside?: boolean;
  model?: string;
  models?: string[];
}

export interface ResetCard {
  until?: string;
  window?: "fiveHour" | "weekly";
}

export interface UsageResets {
  count: number;
  until?: string;
  byWindow?: boolean;
  each?: ResetCard[];
}

export interface UsageResult {
  windows?: UsageWindow[];
  resets?: UsageResets;
  plan?: string;
  until?: string;
  error?: string;
  signIn?: "kept";
}

export interface CPACredential {
  provider?: unknown;
  disabled: false;
  auth_index?: unknown;
  name?: unknown;
  id?: unknown;
  label?: unknown;
  id_token?: unknown;
  quota?: unknown;
  organization_type?: unknown;
  rate_limit_tier?: unknown;
  success?: unknown;
  failed?: unknown;
  requires_sign_in?: unknown;
  adopted_at?: unknown;
  access_token_expires_at?: unknown;
  [key: string]: unknown;
}

export interface PassiveReading {
  windows: UsageWindow[];
  observedAt: number;
  plan?: string;
  inventory?: boolean;
}

export interface UsageReading {
  windows: UsageWindow[];
  extraWindows?: UsageWindow[];
  resets?: UsageResets;
  plan?: string;
  until?: string;
  inventory?: boolean;
  inventoryAt?: number;
  fableExcluded?: boolean;
}

interface ApiCallTemplate {
  method: string;
  url: string;
  header?: Readonly<Record<string, string>>;
}

export type ApiCallFn = (template: ApiCallTemplate, optionalMs?: number) => Promise<unknown>;

export interface AdapterMemo {
  plainUntil?: number;
  plan?: string;
  until?: string;
  profileAt?: number;
  profileDueAt?: number;
  inventoryAt?: number;
  resets?: UsageResets;
  [key: string]: unknown;
}

export interface AdapterReadContext {
  now: number;
  memo: AdapterMemo;
  passive?: PassiveReading;
  inventoryTtl?: number;
}

export interface UsageAdapter {
  read(apiCall: ApiCallFn, credential: CPACredential, context: AdapterReadContext): Promise<UsageReading>;
  passive?(credential: CPACredential, now: number): PassiveReading | undefined;
  plan?(credential: CPACredential): string | undefined;
}

export type UsageAdapterMap = Record<string, UsageAdapter>;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

type TimeoutFn = (ms: number) => AbortSignal;

export interface CreateUsageOptions {
  request?: FetchLike;
  now?: () => number;
  timeout?: TimeoutFn;
  adapters?: UsageAdapterMap;
  blocked?: Map<string, string>;
}

export interface UsageHook {
  (getAuth: GetAuthFn): Promise<UsageResult>;
  fableExcluded(auth: PluginAuth | undefined, callerSignal?: AbortSignal): Promise<boolean>;
}

export interface ParsedModelFilter {
  include: string[];
  exclude: string[];
}

interface ModelApiConfig {
  id?: string;
  npm?: string;
  [key: string]: unknown;
}

interface ModelCapabilities {
  reasoning?: boolean;
  [key: string]: unknown;
}

export interface ModelEntry {
  id: string;
  name: string;
  capabilities?: ModelCapabilities;
  variants?: Record<string, Record<string, unknown>>;
  api?: ModelApiConfig;
  [key: string]: unknown;
}

export interface ProviderConfig {
  name?: string;
  npm?: string;
  models?: Record<string, Partial<ModelEntry>>;
  [key: string]: unknown;
}

export interface MagpieConfig {
  provider?: Record<string, ProviderConfig>;
  [key: string]: unknown;
}

interface PromptOption {
  label: string;
  value: string;
}

interface AuthPrompt {
  type: "text" | "password" | "select";
  key: keyof AuthorizeInputs;
  message: string;
  validate?: (value: string | undefined) => string | undefined;
  options?: PromptOption[];
}

interface AuthMethod {
  type: "api";
  label: string;
  prompts: AuthPrompt[];
  authorize(inputs?: AuthorizeInputs): Promise<AuthorizeResult>;
}

export interface LoaderResult {
  baseURL?: string;
  apiKey?: string;
  fetch?: FetchLike;
}

export interface PluginHooks {
  config(cfg: MagpieConfig): Promise<void>;
  auth: {
    provider: "cpa";
    usage: UsageHook;
    methods: AuthMethod[];
    loader(getAuth: GetAuthFn): Promise<LoaderResult>;
  };
  provider: {
    id: "cpa";
    models(provider?: ProviderConfig, ctx?: { auth?: PluginAuth; signal?: AbortSignal }): Promise<Record<string, ModelEntry>>;
  };
}
