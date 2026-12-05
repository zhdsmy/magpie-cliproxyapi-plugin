export const USAGE_BUDGET_MS = 15_000;
export const OPTIONAL_INVENTORY_RESERVE_MS = 14_000;
export const OPTIONAL_SUBREQUEST_TIMEOUT_MS = 3_000;
export const DISCOVERY_TIMEOUT_MS = 10_000;
export const CONNECTION_CHECK_TIMEOUT_MS = 5_000;
export const FABLE_WAIT_MS = 5_000;

export const READ_TTL_MS = 300_000;
export const SIGN_IN_RECHECK_MS = 60_000;
export const IDLE_TTL_MS = 1_800_000;
export const STALE_MAX_AGE_MS = 900_000;
export const LIST_TTL_MS = 15_000;
export const INVENTORY_TTL_MS = 1_800_000;
export const REFRESH_MIN_TTL_MS = 1_620_000;
export const REFRESH_STAGGER_MAX_MS = IDLE_TTL_MS - REFRESH_MIN_TTL_MS;
export const SIGNAL_MAX_AGE_MS = 300_000;
export const SIGNAL_MAX_FUTURE_MS = 60_000;
export const PROFILE_TTL_MS = 86_400_000;
export const PROFILE_RETRY_MS = 1_800_000;
export const PLAIN_FALLBACK_TTL_MS = 86_400_000;
export const UPSTREAM_BACKOFF_MAX_MS = 3_600_000;

export const MAX_LIST_BYTES = 1 << 20;
export const MAX_API_CALL_BYTES = 256 << 10;
export const MAX_AUTH_INDEX_LENGTH = 128;
export const MAX_CONCURRENT_READS = 2;
export const MODEL_FILTER_MAX_LENGTH = 500;

export const DEFAULT_MANAGEMENT_PATH = "/v8/management";
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
export const CLAUDE_USAGE_HEADER: Readonly<Record<string, string>> = {
  Authorization: "Bearer $TOKEN$",
  "anthropic-beta": "oauth-2025-04-20",
  // CPA v8.1.12 defaultClaudeFingerprintUserAgent (internal/runtime/executor/helps/claude_device_profile.go:23)
  "User-Agent": "claude-cli/2.1.321 (external, cli)",
  Accept: "application/json",
};

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CODEX_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
// CPA v8.1.12 Codex default User-Agent (internal/runtime/executor/codex_executor_request.go:32)
export const CODEX_USER_AGENT = "codex-tui/0.154.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.154.0)";

export const CLOAKED_FABLE_PREFIX = "claude-fable-5-dd-";
export const MANAGEMENT_REJECTED_MESSAGE = "CPA management access rejected; check key and remote access";
export const UPSTREAM_REJECTED_MESSAGE = "CPA upstream credential rejected; refresh it in CPA";

export const MAX_DATE_MS = 8.64e15;
export const MAX_DATE_SECONDS = 8.64e12;
