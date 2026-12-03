import {
  CODEX_CREDITS_URL,
  CODEX_USAGE_URL,
  CODEX_USER_AGENT,
  INVENTORY_TTL_MS,
  MAX_DATE_SECONDS,
  OPTIONAL_SUBREQUEST_TIMEOUT_MS,
} from "../constants.ts";
import {
  UsageError,
  isObject,
  isPermanentError,
  isPlainObject,
  optionalTime,
  parseSignalMap,
} from "../http.ts";
import type {
  AdapterReadContext,
  ApiCallFn,
  CPACredential,
  PassiveReading,
  UsageReading,
  UsageResets,
  UsageWindow,
} from "../types.ts";

const CODEX_PLANS = new Set(["free", "go", "plus", "pro", "team", "business", "enterprise", "edu"]);

const DURATION_UNITS: ReadonlyArray<readonly [string, number]> = [
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

function codexPlan(value: unknown): string | undefined {
  return typeof value === "string" && CODEX_PLANS.has(value) ? value : undefined;
}

function codexWindows(data: unknown, now: number): UsageWindow[] {
  const rateLimit = isObject(data) && isObject(data.rate_limit) ? data.rate_limit : undefined;
  const windows: UsageWindow[] = [];
  for (const row of [rateLimit?.primary_window, rateLimit?.secondary_window]) {
    if (!isObject(row)) continue;
    const usedPercent = row.used_percent;
    const span = row.limit_window_seconds;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) ||
        usedPercent < 0 || usedPercent > 100 ||
        typeof span !== "number" || !Number.isSafeInteger(span) || span <= 0) continue;
    let reset = row.reset_at;
    if (reset == null && row.reset_after_seconds != null) {
      const after = row.reset_after_seconds;
      if (typeof after !== "number" || !Number.isFinite(after) || after < 0) continue;
      reset = now / 1000 + after;
    }
    if (reset != null && (typeof reset !== "number" || !Number.isFinite(reset) || reset <= 0 || reset > MAX_DATE_SECONDS)) {
      continue;
    }
    const [unit, seconds] = DURATION_UNITS.find(([, unitSeconds]) => span % unitSeconds === 0) ?? ["second", 1];
    const count = span / seconds;
    const window: UsageWindow = { name: count + " " + unit + (count === 1 ? "" : "s"), used: usedPercent, span };
    if (typeof reset === "number") window.resetsAt = new Date(reset * 1000).toISOString();
    windows.push(window);
  }
  if (!windows.length) throw new UsageError("CPA returned no valid Codex quota windows");
  return windows;
}

function codexResets(block: unknown, now: number): UsageResets | undefined {
  if (!isPlainObject(block)) return;
  const count = block.available_count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) return;
  const each: Array<{ until: string }> = [];
  const seen = new Set<string>();
  const credits = Array.isArray(block.credits) ? block.credits : [];
  for (const credit of credits) {
    if (!isObject(credit) || credit.status !== "available" || credit.reset_type !== "codex_rate_limits") continue;
    if (typeof credit.id !== "string" || !credit.id.trim() || seen.has(credit.id)) return;
    seen.add(credit.id);
    const until = optionalTime(credit.expires_at);
    if (!until || Date.parse(until) <= now) continue;
    each.push({ until });
  }
  each.sort((a, b) => a.until.localeCompare(b.until));
  return {
    count,
    byWindow: false,
    ...(each[0] ? { until: each[0].until } : {}),
    ...(each.length === count ? { each } : {}),
  };
}

export async function readCodexUsage(
  apiCall: ApiCallFn,
  credential: CPACredential,
  { now, memo, passive, inventoryTtl = INVENTORY_TTL_MS }: AdapterReadContext,
): Promise<UsageReading> {
  const header: Record<string, string> = {
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "User-Agent": CODEX_USER_AGENT,
  };
  const idToken = isObject(credential.id_token) ? credential.id_token : undefined;
  const accountId = idToken?.chatgpt_account_id;
  if (typeof accountId === "string" && accountId.trim() && !/[\r\n]/.test(accountId)) {
    header["Chatgpt-Account-Id"] = accountId.trim();
  }
  const data = passive ? undefined
    : await apiCall({ method: "GET", url: CODEX_USAGE_URL, header });
  const windows = passive?.windows ?? codexWindows(data, now);
  const inlineCredits = isObject(data) ? data.rate_limit_reset_credits : undefined;
  const hasFreshInventory = typeof memo.inventoryAt === "number" && memo.inventoryAt + inventoryTtl > now;
  if (inlineCredits != null || !hasFreshInventory) {
    memo.inventoryAt = now;
    memo.resets = undefined;
    try {
      const block = inlineCredits ?? await apiCall({
        method: "GET",
        url: CODEX_CREDITS_URL,
        header: { ...header, Accept: "application/json", "OpenAI-Beta": "codex-1", Originator: "Codex Desktop" },
      }, OPTIONAL_SUBREQUEST_TIMEOUT_MS);
      memo.resets = codexResets(block, now);
    } catch (error) {
      if (isPermanentError(error)) throw error;
      // Inventory failures are remembered for 30 minutes; the windows remain usable.
    }
  }
  return {
    windows,
    plan: passive?.plan ?? codexPlan(isObject(data) ? data.plan_type : undefined),
    resets: memo.resets,
    inventory: true,
    inventoryAt: memo.inventoryAt,
  };
}

export function codexSignalWindows(credential: CPACredential, now: number): PassiveReading | undefined {
  const parsed = parseSignalMap(credential?.quota, now);
  if (!parsed) return;
  const { signals, observedAt } = parsed;
  const number = (key: string): number =>
    /^\d{1,12}(\.\d{1,9})?$/.test(signals.get(key) ?? "") ? Number(signals.get(key)) : NaN;
  const rate_limit: Record<string, { used_percent: number; limit_window_seconds: number; reset_at: number }> = {};
  for (const key of ["primary", "secondary"]) {
    const prefix = "x-codex-" + key + "-";
    const reset = number(prefix + "reset-at");
    const resetAfter = number(prefix + "reset-after-seconds");
    const reset_at = Number.isFinite(reset) ? reset : observedAt / 1000 + resetAfter;
    if (!Number.isFinite(reset_at) || reset_at * 1000 <= now) return;
    rate_limit[key + "_window"] = {
      used_percent: number(prefix + "used-percent"),
      limit_window_seconds: number(prefix + "window-minutes") * 60,
      reset_at,
    };
  }
  try {
    const windows = codexWindows({ rate_limit }, now);
    if (windows.length !== 2) return;
    return { windows, observedAt, plan: codexPlan(signals.get("x-codex-plan-type")) };
  } catch {
    return;
  }
}
