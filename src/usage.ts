import { createHash } from "node:crypto";
import { claudeCredentialPlan, claudeSignalWindows, readClaudeUsage } from "./adapters/claude.ts";
import { codexSignalWindows, readCodexUsage } from "./adapters/codex.ts";
import {
  FABLE_WAIT_MS,
  IDLE_TTL_MS,
  INVENTORY_TTL_MS,
  LIST_TTL_MS,
  MANAGEMENT_REJECTED_MESSAGE,
  MAX_API_CALL_BYTES,
  MAX_AUTH_INDEX_LENGTH,
  MAX_CONCURRENT_READS,
  MAX_LIST_BYTES,
  OPTIONAL_INVENTORY_RESERVE_MS,
  READ_TTL_MS,
  REFRESH_STAGGER_MAX_MS,
  SIGN_IN_RECHECK_MS,
  STALE_MAX_AGE_MS,
  UPSTREAM_BACKOFF_MAX_MS,
  UPSTREAM_REJECTED_MESSAGE,
  USAGE_BUDGET_MS,
} from "./constants.ts";
import {
  UsageError,
  getRetryAfter,
  getUpstreamStatus,
  isObject,
  isPermanentError,
  parseJSON,
  readJSON,
  within,
} from "./http.ts";
import type {
  AdapterMemo,
  ApiCallFn,
  CPACredential,
  CreateUsageOptions,
  GetAuthFn,
  PluginAuth,
  UsageAdapter,
  UsageAdapterMap,
  UsageHook,
  UsageReading,
  UsageResets,
  UsageResult,
  UsageWindow,
} from "./types.ts";
import { managementBase, managementHeaders, managementScope } from "./url.ts";

interface CacheEntry {
  value?: UsageResult;
  error?: string;
  fableExcluded?: boolean;
  updatedAt?: number;
  expiresAt?: number;
  retryAt?: number;
  pending?: Promise<CacheEntry>;
}

interface CredentialListCache {
  at: number;
  files: Promise<unknown[]>;
  models?: Promise<Set<string>[]>;
}

interface UpstreamCredentialState {
  memo: AdapterMemo;
  failures: number;
  retryAt: number;
  reading?: UsageReading;
  readAt?: number;
  readTrafficCount?: number;
  readVersion?: string;
  error?: UsageError;
  pending?: Promise<UsageReading>;
}

type ReadEntryResult =
  | { empty: true; blocked?: undefined; entry?: undefined }
  | { empty?: undefined; blocked: string; entry?: undefined }
  | { empty?: undefined; blocked?: undefined; entry: CacheEntry };

type CredentialOutcome =
  | { reading: UsageReading; error?: undefined }
  | { reading?: undefined; error: unknown };

function isEnabledCredential(row: unknown): row is CPACredential {
  return isObject(row) && row.disabled === false;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function credentialTrafficCount(credential: CPACredential): number | undefined {
  if (!isNonNegativeInteger(credential.success) || !isNonNegativeInteger(credential.failed)) return;
  const total = credential.success + credential.failed;
  return Number.isSafeInteger(total) ? total : undefined;
}

function isSignInRequired(credential: CPACredential, now: number): boolean {
  if (credential.requires_sign_in !== true) return false;
  const expiresAt = typeof credential.access_token_expires_at === "string"
    ? Date.parse(credential.access_token_expires_at)
    : NaN;
  return !(expiresAt > now);
}

function credentialVersion(credential: CPACredential): string | undefined {
  const requiresSignIn = typeof credential.requires_sign_in === "boolean" ? credential.requires_sign_in : undefined;
  const adoptedAt = typeof credential.adopted_at === "string" ? credential.adopted_at : undefined;
  const accessTokenExpiresAt = typeof credential.access_token_expires_at === "string"
    ? credential.access_token_expires_at
    : undefined;
  if (requiresSignIn === undefined && adoptedAt === undefined && accessTokenExpiresAt === undefined) return;
  return JSON.stringify([requiresSignIn ?? null, adoptedAt ?? null, accessTokenExpiresAt ?? null]);
}

function clampRefreshAt(at: number, target: number | undefined): number {
  return target !== undefined && target < at + READ_TTL_MS
    ? Math.max(at + 1, target)
    : at + READ_TTL_MS;
}

// Deterministic per-credential stagger subtracted from the 30-minute refresh intervals so
// credentials on one CPA spread across 27–30 minutes without randomness.
function credentialStagger(upstreamKey: string): number {
  return createHash("sha256").update(upstreamKey).digest().readUInt32BE(0) % REFRESH_STAGGER_MAX_MS;
}

function hasExpiredWindow(windows: readonly UsageWindow[], now: number): boolean {
  return windows.some(window => window.resetsAt !== undefined && !(Date.parse(window.resetsAt) > now));
}

function credentialLabel(credential: CPACredential): string {
  const provider = credential.provider === "claude"
    ? "Claude"
    : credential.provider === "codex"
      ? "Codex"
      : String(credential.provider);
  const label = typeof credential.label === "string" ? credential.label.trim() : "";
  return provider + " " + (label && !/[@\x00-\x1f\x7f]/.test(label) ? label : String(credential.auth_index).slice(0, 8));
}

// Quota adapters keyed by CPA's `files[].provider`. read(apiCall, credential, { now, memo }) returns
// { windows, resets?, plan?, inventory? } where apiCall sends one inner request through CPA's management
// api-call and memo persists per credential; passive(credential, now) may return { windows,
// observedAt, plan?, inventory? } from CPA data; plan(credential) may return a display-only fallback
// plan from live CPA credential fields; inventory: false needs no active inventory read.
const usageAdapters: UsageAdapterMap = {
  claude: { read: readClaudeUsage, passive: claudeSignalWindows, plan: claudeCredentialPlan },
  codex: { read: readCodexUsage, passive: codexSignalWindows },
};

function liveUntil(until: string | undefined, now: number): string | undefined {
  return until && Date.parse(until) > now ? until : undefined;
}

// Several credentials on one CPA share one Magpie account, so their plans are told together:
// "<plan> x N" when every credential in the pool shares the same provider and plan (ChatGPT plans
// prefixed so they never read as Claude's Pro), "Mixed (N)" when plans or providers differ or some
// credentials have no known plan, and nothing when none has a known plan.
function poolPlan(entries: ReadonlyArray<{ provider: unknown; plan: string | undefined }>): string | undefined {
  const known = entries.filter((entry): entry is { provider: unknown; plan: string } =>
    typeof entry.plan === "string" && entry.plan.length > 0);
  if (!known.length) return;
  const [{ provider, plan }] = known;
  if (known.length === entries.length && known.every(entry => entry.provider === provider && entry.plan === plan)) {
    const name = provider === "codex" ? "ChatGPT " + plan[0].toUpperCase() + plan.slice(1) : plan;
    return name + " x " + entries.length;
  }
  return "Mixed (" + entries.length + ")";
}

function liveResets(resets: UsageResets | undefined, now: number): UsageResets | undefined {
  if (!resets || !Array.isArray(resets.each)) return resets;
  const each = resets.each.filter(card => !card.until || Date.parse(card.until) > now);
  if (!each.length) return;
  const { until: _until, ...rest } = resets;
  const live: UsageResets = { ...rest, count: each.length, each };
  if (each[0].until) live.until = each[0].until;
  return live;
}

function retryAfter(header: unknown, now: number): number | undefined {
  if (!isObject(header)) return;
  for (const [key, values] of Object.entries(header)) {
    if (key.toLowerCase() !== "retry-after") continue;
    const value = String(Array.isArray(values) ? values[0] : values).trim();
    const ms = /^\d{1,9}$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }
}

// Repeated upstream failures double the 300s pause up to an hour; a longer Retry-After wins up to that cap.
function upstreamDelay(error: unknown, failures: number): number {
  const backoff = Math.min(READ_TTL_MS * 2 ** Math.min(failures - 1, 4), UPSTREAM_BACKOFF_MAX_MS);
  return Math.min(Math.max(backoff, getRetryAfter(error) ?? 0), UPSTREAM_BACKOFF_MAX_MS);
}

export function createUsage({
  request = (...args) => fetch(...args),
  now = () => Date.now(),
  timeout = ms => AbortSignal.timeout(ms),
  adapters = usageAdapters,
  blocked = new Map<string, string>(),
}: CreateUsageOptions = {}): UsageHook {
  const cache = new Map<string, CacheEntry>(); // per Magpie selection: the rendered reading
  const lists = new Map<string, CredentialListCache>(); // per management scope: one credential list shared for 15s
  const upstream = new Map<string, UpstreamCredentialState>(); // per CPA credential: upstream readings shared by every selection
  const activeReads = new Map<string, Set<Promise<void>>>(); // per management scope: at most two upstream credential reads

  const adapterPlan = (credential: CPACredential): string | undefined =>
    typeof credential.provider === "string" && Object.hasOwn(adapters, credential.provider)
      ? adapters[credential.provider].plan?.(credential)
      : undefined;

  const render = (entry: CacheEntry): UsageResult =>
    entry.value && (!entry.error || (entry.updatedAt !== undefined && now() - entry.updatedAt <= STALE_MAX_AGE_MS))
      ? entry.value
      : { error: entry.error, signIn: "kept" };

  const readEntry = async (getAuth: GetAuthFn): Promise<ReadEntryResult> => {
    const startedAt = now();
    const signal = timeout(USAGE_BUDGET_MS);
    const auth = await within(Promise.resolve().then(getAuth), signal);
    const metadata = auth?.metadata;
    if (auth?.type !== "api" || !metadata?.managementKey) return { empty: true };
    if (typeof metadata.managementKey !== "string") throw new UsageError("Check the CPA management key");
    const managementKey = metadata.managementKey;
    const base = managementBase(metadata);
    const selection = metadata.credential ?? "";
    if (typeof selection !== "string") throw new UsageError("Check the CPA credential selection");
    const scope = managementScope(base, managementKey);
    const alreadyBlocked = blocked.get(scope);
    if (alreadyBlocked !== undefined) return { blocked: alreadyBlocked };
    const modelRouting = metadata.modelRouting === "enabled";
    const passiveOnly = metadata.usageMode === "passive-only";
    const key = JSON.stringify([scope, selection, modelRouting, passiveOnly]);
    let entry = cache.get(key);
    if (!entry) {
      entry = {};
      cache.set(key, entry);
    }
    if (entry.pending) {
      await within(entry.pending, signal);
      return { entry };
    }
    if (
      (entry.value && entry.expiresAt !== undefined && now() < entry.expiresAt) ||
      (entry.retryAt !== undefined && now() < entry.retryAt)
    ) {
      return { entry };
    }

    const call = (path: string, maxBytes: number, body?: unknown, optionalMs?: number): Promise<unknown> => {
      // Leave time to return valid windows if the optional inventory endpoint stalls.
      if (optionalMs) {
        optionalMs = Math.min(optionalMs, OPTIONAL_INVENTORY_RESERVE_MS - (now() - startedAt));
        if (optionalMs <= 0) throw new UsageError("Optional CPA inventory budget exhausted");
      }
      const requestSignal = optionalMs ? AbortSignal.any([signal, timeout(optionalMs)]) : signal;
      return within((async () => {
        requestSignal.throwIfAborted();
        const blockedMessage = blocked.get(scope);
        if (blockedMessage !== undefined) throw new UsageError(blockedMessage, { permanent: true });
        const response = await request(base + path, {
          method: body === undefined ? "GET" : "POST",
          headers: managementHeaders(managementKey),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: "error",
          signal: requestSignal,
        });
        if (response.status !== 200) {
          const permanent = response.status === 401 || response.status === 403;
          const message = permanent
            ? MANAGEMENT_REJECTED_MESSAGE
            : "CPA management request failed (HTTP " + response.status + "); retry later";
          if (permanent) blocked.set(scope, message);
          try { await response.body?.cancel(); } catch {}
          throw new UsageError(message, { permanent });
        }
        return readJSON(response, maxBytes);
      })(), requestSignal);
    };

    const limited = async <T>(readFn: () => Promise<T>): Promise<T> => {
      let release: (() => void) | undefined;
      const active = activeReads.get(scope) ?? new Set<Promise<void>>();
      activeReads.set(scope, active);
      while (active.size >= MAX_CONCURRENT_READS) await within(Promise.race(active), signal);
      signal.throwIfAborted();
      const blockedMessage = blocked.get(scope);
      if (blockedMessage !== undefined) throw new UsageError(blockedMessage, { permanent: true });
      const slot = new Promise<void>(resolve => { release = resolve; });
      active.add(slot);
      try {
        return await readFn();
      } finally {
        active.delete(slot);
        release?.();
      }
    };

    // Accounts on one CPA refreshed together share a single credential list.
    const credentialList = (): Promise<unknown[]> => {
      let list = lists.get(scope);
      if (!list || now() - list.at >= LIST_TTL_MS) {
        list = {
          at: now(),
          files: call("/credentials", MAX_LIST_BYTES).then(credentials => {
            if (!isObject(credentials) || !Array.isArray(credentials.files)) {
              throw new UsageError("Invalid CPA credential list", { stale: false });
            }
            return credentials.files;
          }),
        };
        lists.set(scope, list);
        list.files.catch(() => {
          if (lists.get(scope) === list) lists.delete(scope);
        });
      }
      return within(list.files, signal);
    };

    // Upstream reads are cached per credential, so every selection naming it shares one reading,
    // one in-flight request and one backoff. CPA's passive signals supply the windows when they
    // are recent; idle credentials whose CPA traffic counters have not changed reuse the last
    // reading for up to 30 minutes (staggered per credential across 27–30 minutes); the reset
    // inventory and extra windows refresh on the same staggered 27–30 minute cadence.
    const credentialReading = async (
      credential: CPACredential,
      adapter: UsageAdapter,
      apiCall: ApiCallFn,
      noteRefreshAt: (at: number) => void,
    ): Promise<UsageReading> => {
      const t = now();
      const passive = adapter.passive?.(credential, t);
      const credentialPlan = adapter.plan?.(credential);
      if (passiveOnly) {
        if (passive) {
          const plan = passive.plan ?? credentialPlan;
          return {
            windows: passive.windows,
            ...(plan ? { plan } : {}),
            fableExcluded: false,
          };
        }
        throw new UsageError("No recent passive quota signals from CPA", { stale: false });
      }
      if (isSignInRequired(credential, t)) {
        noteRefreshAt(t + SIGN_IN_RECHECK_MS);
        throw new UsageError(UPSTREAM_REJECTED_MESSAGE);
      }
      const upstreamKey = JSON.stringify([scope, credential.auth_index]);
      let state = upstream.get(upstreamKey);
      if (!state) {
        state = { memo: {}, failures: 0, retryAt: 0 };
        upstream.set(upstreamKey, state);
      }
      const version = credentialVersion(credential);
      const forceRead = !state.pending &&
        t < state.retryAt &&
        getUpstreamStatus(state.error) === 401 &&
        version !== undefined &&
        state.readVersion !== undefined &&
        version !== state.readVersion;
      if (forceRead) {
        state.failures = 0;
        state.retryAt = 0;
        state.error = undefined;
      }
      const stagger = credentialStagger(upstreamKey);
      const idleTtl = IDLE_TTL_MS - stagger;
      const inventoryTtl = INVENTORY_TTL_MS - stagger;
      const trafficCount = credentialTrafficCount(credential);
      const last = state.reading;
      const age = last && state.readAt !== undefined ? t - state.readAt : Infinity;
      const inventoryBase = last ? (last.inventoryAt ?? state.readAt) : undefined;
      const inventoryAge = inventoryBase !== undefined ? t - inventoryBase : Infinity;
      const hasSide = Boolean(last?.inventory || last?.extraWindows?.length);
      // Passive signals carry only the 5-hour and 7-day pair, so the last read's other windows
      // (a model's own week, usage credits) stay beside them until the next read, dropping any
      // whose reset time has already passed.
      const liveExtra = (): UsageWindow[] =>
        (last?.extraWindows ?? []).filter(window => !window.resetsAt || Date.parse(window.resetsAt) > t);
      const toOutput = (reading: UsageReading, at: number): UsageReading => ({
        windows: reading.windows,
        plan: reading.plan ?? credentialPlan,
        until: liveUntil(reading.until, at),
        resets: liveResets(reading.resets, at),
        fableExcluded: Boolean(reading.fableExcluded),
      });
      const fromPassive = (passiveReading: NonNullable<typeof passive>, confirmed = true): UsageReading => ({
        windows: [...passiveReading.windows, ...liveExtra()],
        plan: passiveReading.plan ?? last?.plan ?? credentialPlan,
        until: liveUntil(last?.until, t),
        resets: inventoryAge < inventoryTtl ? liveResets(last?.resets, t) : undefined,
        fableExcluded: confirmed && Boolean(last?.fableExcluded),
      });
      if (!forceRead && last && state.readAt !== undefined && age < READ_TTL_MS) {
        return passive && passive.observedAt > state.readAt
          ? fromPassive(passive)
          : toOutput(last, t);
      }
      // Even in plain mode (cedar_ember refused), re-read on the 30-minute cadence while extra
      // windows (such as Fable's week or "Not in plan") are present, and once a day when the profile is due.
      const profileDue = credential.provider === "claude" &&
        typeof state.memo.profileDueAt === "number" && state.memo.profileDueAt <= t;
      const staleSide = hasSide && inventoryAge >= inventoryTtl;
      if (!forceRead && passive && (passive.inventory === false || (last && !staleSide && !profileDue))) {
        if (passive.inventory !== false && hasSide && inventoryBase !== undefined) {
          noteRefreshAt(inventoryBase + inventoryTtl);
        }
        return fromPassive(passive);
      }
      if (!state.pending && t < state.retryAt) {
        if (passive) return fromPassive(passive, false);
        noteRefreshAt(state.retryAt);
        throw state.error;
      }
      if (
        !forceRead &&
        !state.pending &&
        last &&
        state.readAt !== undefined &&
        state.failures === 0 &&
        trafficCount !== undefined &&
        state.readTrafficCount !== undefined &&
        trafficCount === state.readTrafficCount &&
        age < idleTtl &&
        !hasExpiredWindow(last.windows, t) &&
        !profileDue &&
        !staleSide
      ) {
        const sideDue = hasSide && inventoryBase !== undefined ? inventoryBase + inventoryTtl : Infinity;
        noteRefreshAt(Math.min(state.readAt + idleTtl, sideDue));
        return toOutput(last, t);
      }
      state.pending ??= (async () => {
        try {
          const reading = await limited(() => adapter.read(apiCall, credential, {
            now: t,
            memo: state.memo,
            passive: passive && { ...passive, plan: passive.plan ?? last?.plan },
            inventoryTtl,
          }));
          Object.assign(state, {
            reading,
            readAt: now(),
            readTrafficCount: trafficCount,
            readVersion: version,
            failures: 0,
            retryAt: 0,
            error: undefined,
          });
          return reading;
        } catch (error) {
          state.failures++;
          state.error = error instanceof UsageError ? error : new UsageError("CPA upstream usage request failed; retry later");
          state.retryAt = now() + upstreamDelay(error, state.failures);
          state.readVersion = version;
          throw error;
        } finally {
          state.pending = undefined;
        }
      })();
      try {
        const reading = await within(state.pending, signal);
        return toOutput(reading, now());
      } catch (error) {
        if (isPermanentError(error)) throw error;
        if (passive) return fromPassive(passive, false);
        if (state.retryAt > now()) noteRefreshAt(state.retryAt);
        throw error;
      }
    };

    entry.pending = (async () => {
      let nextRefreshAt: number | undefined;
      const noteRefreshAt = (at: number): void => {
        if (nextRefreshAt === undefined || at < nextRefreshAt) nextRefreshAt = at;
      };
      try {
        const files = await credentialList();
        const rows = files.filter(isEnabledCredential);
        const supported = (row: CPACredential): boolean =>
          typeof row.provider === "string" && Object.hasOwn(adapters, row.provider);
        const matches = selection
          ? rows.filter(row => row.auth_index === selection || row.name === selection)
          : rows.filter(supported);
        if (!matches.length) {
          throw new UsageError(
            selection
              ? "Selected CPA credential is missing or disabled"
              : rows.length
                ? "Quota is not supported for this provider yet"
                : "No enabled CPA credential found",
            { stale: false },
          );
        }
        if (selection && matches.length !== 1) {
          throw new UsageError("Multiple CPA credentials; choose a unique name or auth_index", { stale: false });
        }
        if (rows.length > 1 && entry.value?.windows?.some(window => !window.aside)) entry.value = undefined;
        matches.sort((a, b) =>
          String(a.provider).localeCompare(String(b.provider)) ||
          credentialLabel(a).localeCompare(credentialLabel(b)) ||
          String(a.auth_index).localeCompare(String(b.auth_index)),
        );

        let exclusive: Map<unknown, string[]> | undefined;
        if (modelRouting && !selection && rows.length > 1 && rows.every(supported)) {
          const list = lists.get(scope);
          if (list) {
            list.models ??= Promise.all(rows.map(credential => limited(async () => {
              const name = credential.name || credential.id;
              if (typeof name !== "string" || !name.trim()) throw new UsageError("Missing CPA credential name or ID");
              const payload = await call("/credentials/models?name=" + encodeURIComponent(name), MAX_LIST_BYTES);
              if (!isObject(payload) || !Array.isArray(payload.models)) {
                throw new UsageError("Invalid CPA credential model list");
              }
              const ids = new Set<string>();
              for (const model of payload.models) {
                if (!isObject(model) || typeof model.id !== "string" || !model.id.trim()) {
                  throw new UsageError("Invalid CPA credential model list");
                }
                ids.add(model.id.toLowerCase());
              }
              return ids;
            })));
            try {
              const sets = await within(list.models, signal);
              exclusive = new Map(rows.map((credential, index) => [
                credential.auth_index,
                [...sets[index]].filter(id => sets.every((set, other) => other === index || !set.has(id))),
              ]));
            } catch (error) {
              if (isPermanentError(error) || blocked.has(scope)) throw error;
              // Any unknown membership leaves the entire pool display-only for this list's 15s lifetime.
            }
          }
        }

        const read = async (credential: CPACredential): Promise<UsageReading> => {
          if (typeof credential.provider !== "string" || !Object.hasOwn(adapters, credential.provider)) {
            throw new UsageError("Quota is not supported for this provider yet", { stale: false });
          }
          const adapter = adapters[credential.provider];
          if (
            typeof credential.auth_index !== "string" ||
            !credential.auth_index.trim() ||
            credential.auth_index.length > MAX_AUTH_INDEX_LENGTH
          ) {
            throw new UsageError("Invalid CPA auth_index; check the selected credential", { stale: false });
          }
          const authIndex = credential.auth_index;
          const apiCall: ApiCallFn = async (template, optionalMs) => {
            const payload = await call("/requests/api-call", MAX_API_CALL_BYTES, {
              ...template,
              auth_index: authIndex,
            }, optionalMs);
            const status = isObject(payload) ? payload.status_code : undefined;
            if (status !== 200) {
              const error = new UsageError(
                status === 401
                  ? UPSTREAM_REJECTED_MESSAGE
                  : status === 429
                    ? "CPA upstream usage request rate-limited; retry later"
                    : "CPA upstream usage request failed; retry later",
              );
              if (typeof status === "number") error.upstreamStatus = status;
              error.retryAfter = retryAfter(isObject(payload) ? payload.header : undefined, now());
              throw error;
            }
            if (!isObject(payload) || typeof payload.body !== "string") throw new UsageError("Invalid CPA usage response");
            return parseJSON(payload.body);
          };
          return credentialReading(credential, adapter, apiCall, noteRefreshAt);
        };

        const readings: CredentialOutcome[] = await Promise.all(matches.map(async (credential): Promise<CredentialOutcome> => {
          try {
            const blockedMessage = blocked.get(scope);
            if (blockedMessage !== undefined) throw new UsageError(blockedMessage, { permanent: true });
            signal.throwIfAborted();
            return { reading: await read(credential) };
          } catch (error) {
            const blockedMessage = blocked.get(scope);
            if (isPermanentError(error) || blockedMessage !== undefined) {
              const msg = blockedMessage ?? (error instanceof Error ? error.message : String(error));
              throw new UsageError(msg, { permanent: true });
            }
            return { error };
          }
        }));
        const blockedAfter = blocked.get(scope);
        if (blockedAfter !== undefined) throw new UsageError(blockedAfter, { permanent: true });
        const successes = readings.filter((result): result is { reading: UsageReading } => result.reading !== undefined);
        if (!successes.length) throw readings[0].error;

        // Copies, so labels never alter the readings other selections share.
        const windows: UsageWindow[] = readings.flatMap(({ reading }, index) => {
          const label = credentialLabel(matches[index]);
          if (!reading) return [{ name: label, display: "Quota unavailable; check credential in CPA", aside: true }];
          const models = exclusive?.get(matches[index].auth_index);
          return reading.windows.map((window): UsageWindow => {
            if (rows.length <= 1) return { ...window };
            const named: UsageWindow = { ...window, name: window.name + " (" + label + ")" };
            if (window.aside) return named;
            // A model's own week counts only its models among the credential's exclusive ones.
            const windowModel = window.model;
            const counted = windowModel ? models?.filter(id => id.includes(windowModel)) : models;
            return { ...named, ...(counted?.length ? { models: counted } : { aside: true }) };
          });
        });

        entry.value = { windows, signIn: "kept" };
        if (matches.length === 1) {
          const reading = successes[0].reading;
          if (reading.resets) entry.value.resets = reading.resets;
          if (reading.plan) entry.value.plan = reading.plan;
          if (reading.until) entry.value.until = reading.until;
        } else {
          const plan = poolPlan(readings.map(({ reading }, index) => {
            const cached = passiveOnly ? undefined : upstream.get(JSON.stringify([scope, matches[index].auth_index]));
            return {
              provider: matches[index].provider,
              plan: reading?.plan ?? cached?.reading?.plan ?? cached?.memo?.plan ?? adapterPlan(matches[index]),
            };
          }));
          if (plan) entry.value.plan = plan;
        }
        // Only exclude Fable when EVERY enabled credential on this CPA is covered and confirmed Pro without Fable.
        entry.fableExcluded = matches.length === rows.length &&
          readings.every((result, index) => matches[index].provider === "claude" && result.reading?.fableExcluded === true);
        const completedAt = now();
        entry.updatedAt = completedAt;
        entry.expiresAt = clampRefreshAt(completedAt, nextRefreshAt);
        entry.retryAt = undefined;
        entry.error = undefined;
      } catch (error) {
        entry.error = error instanceof UsageError
          ? error.message
          : signal.aborted
            ? "CPA usage timed out; check management access"
            : "CPA usage unavailable; check management access";
        entry.fableExcluded = false;
        if (error instanceof UsageError && (!error.stale || error.permanent)) {
          entry.value = undefined;
          entry.expiresAt = undefined;
        }
        entry.retryAt = clampRefreshAt(now(), isPermanentError(error) ? undefined : nextRefreshAt);
      } finally {
        entry.pending = undefined;
      }
      return entry;
    })();
    await within(entry.pending, signal);
    return { entry };
  };

  async function usage(getAuth: GetAuthFn): Promise<UsageResult> {
    try {
      const result = await readEntry(getAuth);
      if (result.empty) return {};
      if (result.blocked !== undefined) return { error: result.blocked, signIn: "kept" };
      return render(result.entry);
    } catch {
      return { error: "CPA usage unavailable; check management configuration", signIn: "kept" };
    }
  }

  // Shared per-account Fable entitlement check for provider.models: reuses the exact same cache,
  // single-flight reads, backoff and 15s budget, bounded by FABLE_WAIT_MS and failing open on any uncertainty.
  usage.fableExcluded = async (auth: PluginAuth | undefined, callerSignal?: AbortSignal): Promise<boolean> => {
    if (callerSignal?.aborted || auth?.metadata?.usageMode === "passive-only") return false;
    try {
      const budget = timeout(FABLE_WAIT_MS);
      const waitSignal = callerSignal ? AbortSignal.any([callerSignal, budget]) : budget;
      const pending = readEntry(() => auth);
      pending.catch(() => {});
      const result = await within(pending, waitSignal);
      const entry = result.entry;
      return Boolean(entry && !entry.error && entry.fableExcluded === true);
    } catch {
      return false;
    }
  };

  return usage;
}
