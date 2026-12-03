import {
  CLAUDE_PROFILE_URL,
  CLAUDE_USAGE_HEADER,
  CLAUDE_USAGE_URL,
  MAX_DATE_MS,
  OPTIONAL_SUBREQUEST_TIMEOUT_MS,
  PLAIN_FALLBACK_TTL_MS,
  PROFILE_RETRY_MS,
  PROFILE_TTL_MS,
} from "../constants.ts";
import {
  UsageError,
  getRetryAfter,
  getUpstreamStatus,
  isObject,
  isPermanentError,
  isPlainObject,
  optionalTime,
  parseSignalMap,
} from "../http.ts";
import type {
  AdapterMemo,
  AdapterReadContext,
  ApiCallFn,
  CPACredential,
  PassiveReading,
  ResetCard,
  UsageReading,
  UsageResets,
  UsageWindow,
} from "../types.ts";

const CLAUDE_GRANT_ID = /^[a-z0-9_-]{1,40}$/;

const CLAUDE_WINDOW_SPECS: ReadonlyArray<readonly [string, string, number]> = [
  ["five_hour", "5 hours", 18000],
  ["seven_day", "7 days", 604800],
];

const CLAUDE_SIGNAL_SPECS: ReadonlyArray<readonly [string, string, number]> = [
  ["5h", "5 hours", 18000],
  ["7d", "7 days", 604800],
];

function usageWindows(data: unknown): UsageWindow[] {
  const obj = isObject(data) ? data : undefined;
  const windows: UsageWindow[] = [];
  for (const [key, name, span] of CLAUDE_WINDOW_SPECS) {
    const row = obj && isObject(obj[key]) ? obj[key] : undefined;
    const used = row?.utilization;
    if (!row || typeof used !== "number" || !Number.isFinite(used) || used < 0) continue;
    const window: UsageWindow = { name, used, span };
    if (row.resets_at === null && used === 0) {
      // A window which has not started has no reset time yet.
    } else {
      const reset = typeof row.resets_at === "string" ? Date.parse(row.resets_at) : NaN;
      if (!Number.isFinite(reset)) continue;
      window.resetsAt = new Date(reset).toISOString();
    }
    windows.push(window);
  }
  if (!windows.length) throw new UsageError("CPA returned no valid quota windows; check the selected credential");
  return windows;
}

// Plan names follow Claude's current naming (and T3 Code's): the former Max 5x is "Max" and the
// former Max 20x is "Ultra". Only organization_type and rate_limit_tier are read (from the OAuth
// profile or CPA >= v8.1.12's top-level credential fields); unknown values give no plan rather
// than passing Anthropic's raw strings on.
function mapClaudePlan(organizationType: unknown, rateLimitTier: unknown): string | undefined {
  if (organizationType === "claude_pro") return "Pro";
  if (organizationType === "claude_max") {
    return typeof rateLimitTier === "string" && rateLimitTier.includes("20x") ? "Ultra" : "Max";
  }
  if (organizationType === "claude_team") return "Team";
  if (organizationType === "claude_enterprise") return "Enterprise";
  return undefined;
}

function claudePlan(profile: unknown): string | undefined {
  const org = isObject(profile) && isObject(profile.organization) ? profile.organization : undefined;
  return mapClaudePlan(org?.organization_type, org?.rate_limit_tier);
}

export function claudeCredentialPlan(credential: CPACredential): string | undefined {
  if (credential.provider !== "claude") return undefined;
  return mapClaudePlan(credential.organization_type, credential.rate_limit_tier);
}

export function isFableModel(id: unknown): boolean {
  return typeof id === "string" && id.toLowerCase().includes("fable");
}

// Model-scoped weekly limits (e.g. Fable's own week), named and scoped as Magpie's built-in Claude
// names them: "7 days · Fable" counting models whose id contains "fable"; "Fable 5.1" → "fable-5-1".
function claudeScopedWindows(data: unknown, plan: string | undefined): { windows: UsageWindow[]; fableExcluded: boolean } {
  const windows: UsageWindow[] = [];
  const add = (scope: unknown, used: unknown, resetsAt: unknown) => {
    if (typeof scope !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(scope.trim())) return;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return;
    const reset = optionalTime(resetsAt);
    if (reset === undefined) return;
    const model = scope.trim().toLowerCase().replace(/[ .]/g, "-");
    if (windows.some(window => window.model === model)) return;
    const window: UsageWindow = { name: "7 days · " + scope.trim(), used, span: 604800, model };
    if (reset) window.resetsAt = reset;
    windows.push(window);
  };
  const rawLimits: unknown[] = isObject(data) && Array.isArray(data.limits) ? data.limits : [];
  for (const limit of rawLimits) {
    if (!isObject(limit) || limit.kind !== "weekly_scoped") continue;
    const modelObj = isObject(limit.scope) && isObject(limit.scope.model) ? limit.scope.model : undefined;
    add(modelObj?.display_name, limit.percent, limit.resets_at);
  }
  // Fable is granted per account (Pro gets it only now and then). Confirm exclusion only when
  // the profile confirmed Pro, `limits` carries the standard session/weekly entries, and no raw
  // weekly_scoped limit mentions Fable (so a parse failure never falsely drops Fable).
  // Emit a display-only text window (no used/span/model) so Magpie excludes it from summary rows;
  // Fable routing avoidance is handled per account in provider.models.
  const told = rawLimits.some(limit => isObject(limit) && (limit.kind === "session" || limit.kind === "weekly_all"));
  const hasFable = windows.some(window => isFableModel(window.model)) ||
    rawLimits.some(limit => {
      if (!isObject(limit) || limit.kind !== "weekly_scoped") return false;
      const modelObj = isObject(limit.scope) && isObject(limit.scope.model) ? limit.scope.model : undefined;
      return isFableModel(modelObj?.display_name) || isFableModel(modelObj?.id);
    });
  const fableExcluded = plan === "Pro" && told && !hasFable;
  if (fableExcluded) {
    windows.push({ name: "7 days · Fable", display: "Not in plan", aside: true });
  }
  return { windows, fableExcluded };
}

// Paid usage past the plan, shown only while it is on; display only, so it never moves routing.
function claudeCreditsWindow(data: unknown): UsageWindow | undefined {
  const extra = isObject(data) && isObject(data.extra_usage) ? data.extra_usage : undefined;
  const used = extra?.utilization;
  if (extra?.is_enabled !== true || typeof used !== "number" || !Number.isFinite(used) || used < 0) return;
  return { name: "Usage credits", used, aside: true };
}

// Claude usage-limit reset grants ("Reset for free" in Claude Settings > Usage), read from the
// opt-in `cedar_ember` block of the same usage response. Display only: grants are never claimed
// (POST /api/organizations/{org}/reset_rate_limits is never sent). Like CPA's management center,
// one malformed grant rejects the whole block, so a partial list is never shown as complete.
function claudeResets(block: unknown, now: number): UsageResets | undefined {
  if (!isPlainObject(block) || typeof block.eligible !== "boolean") return;
  const grants = block.grants ?? [];
  if (!Array.isArray(grants)) return;
  const each: ResetCard[] = [];
  const seen = new Set<string>();
  for (const grant of grants) {
    if (!isObject(grant)) return;
    const { id, resets_left: left, resets_total: total } = grant;
    if (typeof id !== "string" || !CLAUDE_GRANT_ID.test(id) || seen.has(id)) return;
    seen.add(id);
    if (typeof left !== "number" || !Number.isInteger(left) || left < 0 || left > 100) return;
    if (total !== undefined && (typeof total !== "number" || !Number.isInteger(total) || total < left)) return;
    const until = optionalTime(grant.ends_at);
    if (until === undefined || optionalTime(grant.starts_at) === undefined) return;
    if (!left || (until && Date.parse(until) <= now)) continue;
    const window: ResetCard["window"] =
      grant.type === "session" ? "fiveHour" : grant.type === "weekly" ? "weekly" : undefined;
    for (let i = 0; i < left; i++) {
      const card: ResetCard = {};
      if (until) card.until = until;
      if (window) card.window = window;
      each.push(card);
    }
  }
  if (!each.length) return;
  each.sort((a, b) => a.until === b.until ? 0 : a.until === undefined ? 1 : b.until === undefined ? -1
    : a.until < b.until ? -1 : 1);
  const resets: UsageResets = { count: each.length, each };
  if (each[0].until) resets.until = each[0].until;
  return resets;
}

// The plan comes from the account's OAuth profile, read through the same CPA api-call once a day.
// Its failures never fail the usage reading: a refusal (401/403/404) is not asked again for a day,
// anything else keeps the last plan and is retried on the next active read after 30 minutes (or a
// longer Retry-After, up to a day). Only the daily schedule (`profileDueAt`) wakes a passive-only
// credential, so a persistently failing profile never triggers extra usage reads every 30 minutes.
// Names, emails and ids in the profile are never kept.
async function readClaudeProfile(apiCall: ApiCallFn, now: number, memo: AdapterMemo): Promise<void> {
  if (typeof memo.profileAt === "number" && memo.profileAt > now) return;
  try {
    const profile = await apiCall(
      { method: "GET", url: CLAUDE_PROFILE_URL, header: CLAUDE_USAGE_HEADER },
      OPTIONAL_SUBREQUEST_TIMEOUT_MS,
    );
    memo.plan = claudePlan(profile);
    const org = isObject(profile) && isObject(profile.organization) ? profile.organization : undefined;
    const trial = optionalTime(org?.claude_code_trial_ends_at);
    memo.until = trial && Date.parse(trial) > now ? trial : undefined;
    memo.profileAt = now + PROFILE_TTL_MS;
    memo.profileDueAt = memo.profileAt;
  } catch (error) {
    if (isPermanentError(error)) throw error;
    const status = getUpstreamStatus(error);
    const refused = status === 401 || status === 403 || status === 404;
    const retry = Math.min(Math.max(PROFILE_RETRY_MS, getRetryAfter(error) ?? 0), PROFILE_TTL_MS);
    memo.profileAt = now + (refused ? PROFILE_TTL_MS : retry);
    memo.profileDueAt = now + PROFILE_TTL_MS;
  }
}

export async function readClaudeUsage(
  apiCall: ApiCallFn,
  _credential: CPACredential,
  { now, memo = {} }: AdapterReadContext,
): Promise<UsageReading> {
  const plain = () => apiCall({ method: "GET", url: CLAUDE_USAGE_URL, header: CLAUDE_USAGE_HEADER });
  let data: unknown;
  let inventory = !(typeof memo.plainUntil === "number" && memo.plainUntil > now);
  if (!inventory) {
    data = await plain();
  } else {
    try {
      // One request for windows and grants: Anthropic rate-limits this endpoint hard.
      data = await apiCall({ method: "GET", url: CLAUDE_USAGE_URL + "?cedar_ember=1", header: CLAUDE_USAGE_HEADER });
    } catch (error) {
      // An account or client the opt-in query is refused for still gets its windows (as CodexBar does),
      // and later reads skip the refused query for a day instead of paying two requests each time.
      const status = getUpstreamStatus(error);
      if (status !== 400 && status !== 403) throw error;
      data = await plain();
      memo.plainUntil = now + PLAIN_FALLBACK_TTL_MS;
      inventory = false;
    }
  }
  const baseWindows = usageWindows(data);
  await readClaudeProfile(apiCall, now, memo);
  const { windows: extraWindows, fableExcluded } = claudeScopedWindows(data, memo.plan);
  const credits = claudeCreditsWindow(data);
  if (credits) extraWindows.push(credits);
  const reading: UsageReading = { windows: [...baseWindows, ...extraWindows], extraWindows, inventory, fableExcluded };
  const resets = claudeResets(isObject(data) ? data.cedar_ember : undefined, now);
  if (resets) reading.resets = resets;
  if (memo.plan) reading.plan = memo.plan;
  if (memo.until && Date.parse(memo.until) > now) reading.until = memo.until;
  return reading;
}

// Anthropic's unified rate-limit headers, which CPA keeps per credential from its latest real
// inference response (`quota.signals` in /credentials). Utilization is a 0-1 share and reset a
// Unix time in seconds. Only a recent, complete and unexpired 5-hour plus 7-day pair is used,
// so these windows cost no Anthropic request at all.
export function claudeSignalWindows(credential: CPACredential, now: number): PassiveReading | undefined {
  const parsed = parseSignalMap(credential?.quota, now);
  if (!parsed) return;
  const { signals, observedAt } = parsed;
  const windows: UsageWindow[] = [];
  for (const [key, name, span] of CLAUDE_SIGNAL_SPECS) {
    const used = signals.get("anthropic-ratelimit-unified-" + key + "-utilization") ?? "";
    const reset = signals.get("anthropic-ratelimit-unified-" + key + "-reset") ?? "";
    if (!/^\d{1,6}(\.\d{1,9})?$/.test(used) || !/^\d{1,12}(\.\d{1,9})?$/.test(reset)) return;
    const resetsAt = Math.round(Number(reset) * 1000);
    if (resetsAt <= now || resetsAt > MAX_DATE_MS) return;
    windows.push({
      name,
      used: Math.round(Number(used) * 10_000) / 100,
      span,
      resetsAt: new Date(resetsAt).toISOString(),
    });
  }
  return { windows, observedAt };
}
