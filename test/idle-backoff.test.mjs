import assert from "node:assert/strict";
import test from "node:test";
import { _internal } from "../index.ts";
import { createMockCPA } from "./mock-cpa.mjs";
import { createGate } from "./sync.mjs";

const baseURL = "https://cpa.example.invalid";
const managementKey = "test-mgmt-key-idle-backoff";
const claudeUsageURL = "https://api.anthropic.com/api/oauth/usage";
const claudeProfileURL = "https://api.anthropic.com/api/oauth/profile";
const codexUsageURL = "https://chatgpt.com/backend-api/wham/usage";
const codexCreditsURL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CLAUDE_UA = "claude-cli/2.1.321 (external, cli)";
const CODEX_UA = "codex-tui/0.154.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.154.0)";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const READ_TTL = 300_000;
const MIN_STAGGER_TTL = 27 * MINUTE;
const MAX_STAGGER_TTL = 30 * MINUTE;

const start = Date.parse("2026-11-03T20:00:00Z");
const iso = ms => new Date(ms).toISOString();
const envelope = (body, status_code = 200, header) => ({
  status_code,
  body: JSON.stringify(body),
  ...(header ? { header } : {}),
});

const claudeRow = (auth_index = "claude-one", extra = {}) => ({
  provider: "claude",
  disabled: false,
  auth_index,
  name: auth_index,
  label: auth_index,
  ...extra,
});

const codexRow = (auth_index = "codex-one", extra = {}) => ({
  provider: "codex",
  disabled: false,
  auth_index,
  name: auth_index,
  label: auth_index,
  id_token: { chatgpt_account_id: "fictional-workspace" },
  ...extra,
});

const claudeUsagePayload = (at, extra = {}) => ({
  five_hour: { utilization: 25, resets_at: iso(at + 4 * HOUR) },
  seven_day: { utilization: 40, resets_at: iso(at + 5 * DAY) },
  ...extra,
});

const claudeGrant = (at, extra = {}) => ({
  id: "grant-one",
  resets_total: 1,
  resets_left: 1,
  type: "weekly",
  starts_at: iso(at - DAY),
  ends_at: iso(at + 10 * DAY),
  ...extra,
});

const claudeProfile = (organization_type, rate_limit_tier, extra = {}) => ({
  organization: {
    organization_type,
    rate_limit_tier,
    claude_code_trial_ends_at: null,
    ...extra,
  },
});

const claudeSignals = at => ({
  observed_at: iso(at),
  signals: {
    "Anthropic-Ratelimit-Unified-5h-Utilization": "0.33",
    "Anthropic-Ratelimit-Unified-5h-Reset": String((at + 4 * HOUR) / 1000),
    "Anthropic-Ratelimit-Unified-7d-Utilization": "0.44",
    "Anthropic-Ratelimit-Unified-7d-Reset": String((at + 5 * DAY) / 1000),
  },
});

const codexUsagePayload = (at, extra = {}) => ({
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: 20, limit_window_seconds: 18000, reset_at: (at + 4 * HOUR) / 1000 },
    secondary_window: { used_percent: 35, limit_window_seconds: 604800, reset_at: (at + 5 * DAY) / 1000 },
  },
  ...extra,
});

const codexCreditsPayload = (at, extra = {}) => ({
  available_count: 1,
  credits: [{
    id: "card-one",
    status: "available",
    reset_type: "codex_rate_limits",
    expires_at: iso(at + 10 * DAY),
  }],
  ...extra,
});

const codexSignals = at => ({
  observed_at: iso(at),
  signals: {
    "x-codex-primary-used-percent": "22",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String((at + 4 * HOUR) / 1000),
    "x-codex-secondary-used-percent": "38",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String((at + 5 * DAY) / 1000),
    "x-codex-plan-type": "plus",
  },
});

function createHarness({
  files = () => [claudeRow("claude-one", { success: 10, failed: 2 })],
  claudeUsage = at => envelope(claudeUsagePayload(at)),
  claudePlainUsage,
  profile = () => envelope(claudeProfile("claude_max", "default_claude_max_5x")),
  codexUsage = at => envelope(codexUsagePayload(at)),
  codexCredits = at => envelope(codexCreditsPayload(at)),
  onApiCall,
} = {}) {
  let clock = start;
  const h = {
    files,
    claudeUsage,
    claudePlainUsage,
    profile,
    codexUsage,
    codexCredits,
    requests: [],
    apiCalls: [],
    now: () => clock,
    advance: ms => { clock += ms; },
    setClock: ms => { clock = ms; },
  };
  h.read = _internal.createUsage({
    now: () => clock,
    request: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      h.requests.push({ at: clock, url, body });
      if (url.endsWith("/credentials")) {
        const list = typeof h.files === "function" ? h.files(clock) : h.files;
        return Response.json({ files: list });
      }
      assert.ok(url.endsWith("/requests/api-call"));
      h.apiCalls.push({ at: clock, ...body });
      if (onApiCall) {
        const override = await onApiCall(body, h);
        if (override) return override;
      }
      if (body.url === claudeProfileURL) {
        return Response.json(typeof h.profile === "function" ? h.profile(clock, body) : h.profile);
      }
      if (body.url === claudeUsageURL && h.claudePlainUsage) {
        return Response.json(typeof h.claudePlainUsage === "function" ? h.claudePlainUsage(clock, body) : h.claudePlainUsage);
      }
      if (body.url.startsWith(claudeUsageURL)) {
        return Response.json(typeof h.claudeUsage === "function" ? h.claudeUsage(clock, body) : h.claudeUsage);
      }
      if (body.url === codexUsageURL) {
        return Response.json(typeof h.codexUsage === "function" ? h.codexUsage(clock, body) : h.codexUsage);
      }
      if (body.url === codexCreditsURL) {
        return Response.json(typeof h.codexCredits === "function" ? h.codexCredits(clock, body) : h.codexCredits);
      }
      throw new Error("unexpected api-call URL: " + body.url);
    },
  });
  h.auth = (extra = {}) => ({
    type: "api",
    key: "test-biz-key",
    metadata: { baseURL, managementKey, ...extra },
  });
  h.get = (extra = {}) => h.read(() => h.auth(extra));
  h.usageCalls = (prefix = "") => h.apiCalls.filter(call =>
    call.url !== claudeProfileURL && (!prefix || call.url.startsWith(prefix)));
  h.profileCalls = () => h.apiCalls.filter(call => call.url === claudeProfileURL);
  return h;
}

// Measure a credential's exact staggered idle TTL to the millisecond using only public usage calls.
async function measureIdleTtl({
  auth_index,
  provider = "claude",
  extraMeta = {},
  withSignals = false,
}) {
  let lo = MIN_STAGGER_TTL;
  let hi = MAX_STAGGER_TTL;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const h = createHarness({
      files: at => [provider === "codex"
        ? codexRow(auth_index, { success: 0, failed: 0, ...(withSignals ? { quota: codexSignals(at) } : {}) })
        : claudeRow(auth_index, { success: 0, failed: 0, ...(withSignals ? { quota: claudeSignals(at) } : {}) })],
      claudeUsage: at => envelope({ ...claudeUsagePayload(at), cedar_ember: { eligible: true, grants: [claudeGrant(at)] } }),
    });
    await h.get(extraMeta);
    const initial = h.usageCalls().length;
    // Jump directly to mid (>= READ_TTL so entry cache expires and credentialReading evaluates TTL at mid).
    h.setClock(start + mid);
    await h.get(extraMeta);
    if (h.usageCalls().length > initial) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

test("R1: idle Claude and Codex credentials reuse last reading until staggered 27-30m, dropping expired until/resets", async () => {
  for (const provider of ["claude", "codex"]) {
    let cpaPlan = false;
    const h = createHarness({
      files: () => [provider === "claude"
        ? claudeRow("idle-cred", {
          success: 7,
          failed: 1,
          ...(cpaPlan ? { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" } : {}),
        })
        : codexRow("idle-cred", { success: 7, failed: 1 })],
      claudeUsage: at => envelope({
        ...claudeUsagePayload(at),
        cedar_ember: {
          eligible: true,
          grants: [
            claudeGrant(at, { id: "short", ends_at: iso(start + 10 * MINUTE) }),
            claudeGrant(at, { id: "long", ends_at: iso(start + 10 * DAY) }),
          ],
        },
      }),
      profile: () => envelope(claudeProfile("claude_free", "unknown", {
        claude_code_trial_ends_at: iso(start + 10 * MINUTE),
      })),
      codexCredits: () => envelope({
        available_count: 2,
        credits: [
          { id: "short", status: "available", reset_type: "codex_rate_limits", expires_at: iso(start + 10 * MINUTE) },
          { id: "long", status: "available", reset_type: "codex_rate_limits", expires_at: iso(start + 10 * DAY) },
        ],
      }),
    });

    const first = await h.get();
    const initialUsage = h.usageCalls().length;
    assert.equal(first.resets.count, 2);
    if (provider === "claude") assert.equal(first.until, iso(start + 10 * MINUTE));

    // Step through 5, 10, 15, 20, 25 minutes: all strictly under 27m -> zero upstream calls.
    cpaPlan = true;
    for (const mins of [5, 10, 15, 20, 25]) {
      h.setClock(start + mins * MINUTE);
      const res = await h.get();
      assert.equal(h.usageCalls().length, initialUsage, `${provider} must reuse at ${mins}m`);
      if (mins >= 10) {
        assert.equal(res.resets.count, 1, `${provider} expired reset card dropped during idle reuse`);
        if (provider === "claude") {
          assert.equal(res.until, undefined, "expired trial until dropped during idle reuse");
          assert.equal(res.plan, "Ultra", "live CPA fallback plan updates during idle reuse");
        }
      }
    }

    // At 30 minutes: staggered TTL (<= 30m) has elapsed -> refreshes upstream.
    h.setClock(start + 30 * MINUTE);
    await h.get();
    assert.ok(h.usageCalls().length > initialUsage, `${provider} must refresh by 30m`);
  }
});

test("R1: counter increase (success or failed), counter decrease (CPA restart), and in-flight traffic trigger immediate refresh after 5m cache", async () => {
  for (const [label, initial, next] of [
    ["success increments", { success: 10, failed: 2 }, { success: 11, failed: 2 }],
    ["failed increments", { success: 10, failed: 2 }, { success: 10, failed: 3 }],
    ["CPA restart resets to zero", { success: 10, failed: 2 }, { success: 0, failed: 0 }],
    ["counter decreases", { success: 10, failed: 2 }, { success: 5, failed: 1 }],
  ]) {
    let counts = initial;
    let util = 25;
    const h = createHarness({
      files: () => [claudeRow("live-cred", counts)],
      claudeUsage: at => envelope({ ...claudeUsagePayload(at), five_hour: { utilization: util, resets_at: iso(at + 4 * HOUR) } }),
    });
    assert.equal((await h.get()).windows[0].used, 25);
    assert.equal(h.usageCalls().length, 1);

    counts = next;
    util = 60;
    // Still inside 5m cache -> cached reading holds, identical to baseline.
    h.advance(READ_TTL - 1);
    assert.equal((await h.get()).windows[0].used, 25);
    assert.equal(h.usageCalls().length, 1);

    // At exact 5m boundary -> refreshes immediately, matching baseline real-time responsiveness.
    h.advance(1);
    assert.equal((await h.get()).windows[0].used, 60, label);
    assert.equal(h.usageCalls().length, 2, label);
  }

  // Traffic occurring during an active read changes the count afterwards -> conservative re-read at next 5m expiry.
  let counts = { success: 4, failed: 0 };
  const gate = createGate();
  const h = createHarness({
    files: () => [claudeRow("inflight-cred", counts)],
    onApiCall: async body => {
      if (body.url.startsWith(claudeUsageURL) && gate.count === 0) {
        await gate.wait();
      }
    },
  });
  const pending = h.get();
  await gate.arrived;
  counts = { success: 5, failed: 0 };
  gate.release();
  await pending;
  assert.equal(h.usageCalls().length, 1);

  h.advance(READ_TTL);
  await h.get();
  assert.equal(h.usageCalls().length, 2, "in-flight traffic must cause next 5m check to re-read");
});

test("R1: missing or non-integer/negative counters match baseline v0.0.9 behavior (re-read every 5m)", async () => {
  const invalidCounters = [
    {},
    { success: 5 },
    { failed: 0 },
    { success: null, failed: 0 },
    { success: "5", failed: 0 },
    { success: 5, failed: "0" },
    { success: true, failed: 0 },
    { success: -1, failed: 0 },
    { success: 0, failed: -1 },
    { success: 1.5, failed: 0 },
    { success: NaN, failed: 0 },
    { success: Infinity, failed: 0 },
    { success: Number.MAX_SAFE_INTEGER, failed: 1 },
  ];
  for (const fields of invalidCounters) {
    const h = createHarness({
      files: () => [claudeRow("legacy-cred", fields)],
    });
    await h.get();
    h.advance(READ_TTL);
    await h.get();
    h.advance(READ_TTL);
    await h.get();
    assert.equal(h.usageCalls().length, 3, `expected 3 reads for ${JSON.stringify(fields)}`);
    assert.equal(h.profileCalls().length, 1);
  }
});

test("R1: window past reset time triggers re-read even when traffic count is unchanged; windows without resetsAt still reuse", async () => {
  // 1) Base 5h window resets at start + 10m -> idle reuse at 5m, re-read at 10m.
  let phase = 1;
  const hBase = createHarness({
    files: () => [claudeRow("reset-base", { success: 3, failed: 0 })],
    claudeUsage: at => envelope(phase === 1
      ? {
        five_hour: { utilization: 80, resets_at: iso(start + 10 * MINUTE) },
        seven_day: { utilization: 40, resets_at: iso(at + 5 * DAY) },
      }
      : {
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 40, resets_at: iso(at + 5 * DAY) },
      }),
  });
  assert.equal((await hBase.get()).windows[0].used, 80);
  hBase.advance(5 * MINUTE);
  assert.equal((await hBase.get()).windows[0].used, 80);
  assert.equal(hBase.usageCalls().length, 1, "reuses before reset time");

  phase = 2;
  hBase.advance(5 * MINUTE); // now === start + 10m === resetsAt
  const afterReset = await hBase.get();
  assert.equal(afterReset.windows[0].used, 0);
  assert.equal(afterReset.windows[0].resetsAt, undefined);
  assert.equal(hBase.usageCalls().length, 2, "must re-read once window reaches resetsAt");

  // Unstarted window (resetsAt: undefined) must NOT disable idle reuse on subsequent checks.
  hBase.advance(5 * MINUTE);
  await hBase.get();
  assert.equal(hBase.usageCalls().length, 2, "unstarted window without resetsAt allows idle reuse");

  // 2) Extra window (7 days · Fable) resets at start + 10m -> triggers re-read at 10m.
  const hExtra = createHarness({
    files: () => [claudeRow("reset-extra", { success: 3, failed: 0 })],
    claudeUsage: at => envelope({
      ...claudeUsagePayload(at),
      limits: [
        { kind: "session", group: "session", percent: 25, resets_at: iso(at + 4 * HOUR), scope: null },
        { kind: "weekly_all", group: "weekly", percent: 40, resets_at: iso(at + 5 * DAY), scope: null },
        {
          kind: "weekly_scoped",
          group: "weekly",
          percent: 90,
          resets_at: iso(start + 10 * MINUTE),
          scope: { model: { id: "claude-fable", display_name: "Fable" }, surface: null },
        },
      ],
    }),
  });
  await hExtra.get();
  hExtra.advance(5 * MINUTE);
  await hExtra.get();
  assert.equal(hExtra.usageCalls().length, 1);
  hExtra.advance(5 * MINUTE);
  await hExtra.get();
  assert.equal(hExtra.usageCalls().length, 2, "expired extra window triggers re-read");
});

test("R1: daily profile expiry triggers re-read even when idle with unchanged counter", async () => {
  // Read at t=0 sets profileDueAt = t + 24h. A second read at 24h - 10m (triggered by count change)
  // leaves age = 10m (< 27m) at t = 24h, so only profileDue forces the active refresh at t = 24h.
  let counts = { success: 1, failed: 0 };
  let planTier = "default_claude_max_5x";
  const h = createHarness({
    files: () => [claudeRow("profile-due", counts)],
    profile: () => envelope(claudeProfile("claude_max", planTier)),
  });
  assert.equal((await h.get()).plan, "Max");
  assert.equal(h.profileCalls().length, 1);

  // At 24h - 10m: traffic bumps count -> active usage read (profile still fresh, not re-read).
  counts = { success: 2, failed: 0 };
  h.setClock(start + DAY - 10 * MINUTE);
  assert.equal((await h.get()).plan, "Max");
  const usageBeforeDue = h.usageCalls().length;
  assert.equal(h.profileCalls().length, 1);

  // At 24h - 5m: idle (age = 5m < 27m, profile not due yet) -> reuses.
  h.setClock(start + DAY - 5 * MINUTE);
  await h.get();
  assert.equal(h.usageCalls().length, usageBeforeDue);

  // At 24h: idle (age = 10m < 27m, counter unchanged), but profileDue === true -> refreshes!
  planTier = "default_claude_max_20x";
  h.setClock(start + DAY);
  assert.equal((await h.get()).plan, "Ultra");
  assert.equal(h.usageCalls().length, usageBeforeDue + 1);
  assert.equal(h.profileCalls().length, 2);
});

test("R1: stale inventory/extra windows trigger refresh even when age < idleTtl", async () => {
  // Codex reads wham/usage + credits at t=0 (inventoryAt = 0).
  // At t=20m, traffic changes count -> active read refreshes wham/usage (readAt = 20m) while
  // hasFreshInventory stays true (inventoryAt remains 0).
  // At t=30m, credential is idle and age is only 10m (< 27m), yet inventoryAge = 30m >= inventoryTtl -> refreshes!
  let counts = { success: 1, failed: 0 };
  const h = createHarness({
    files: () => [codexRow("codex-side", counts)],
  });
  await h.get();
  assert.equal(h.usageCalls(codexUsageURL).length, 1);
  assert.equal(h.usageCalls(codexCreditsURL).length, 1);

  counts = { success: 2, failed: 0 };
  h.setClock(start + 20 * MINUTE);
  await h.get();
  assert.equal(h.usageCalls(codexUsageURL).length, 2);
  assert.equal(h.usageCalls(codexCreditsURL).length, 1, "inventory still fresh at 20m");

  // At 25m: idle, age=5m, inventoryAge=25m (< 27m) -> reuses!
  h.setClock(start + 25 * MINUTE);
  await h.get();
  assert.equal(h.usageCalls(codexUsageURL).length, 2);
  assert.equal(h.usageCalls(codexCreditsURL).length, 1);

  // At 30m: idle, age=10m (< 27m), count unchanged, but inventoryAge=30m >= inventoryTtl -> refreshes credits!
  h.setClock(start + 30 * MINUTE);
  await h.get();
  assert.equal(h.usageCalls(codexUsageURL).length, 3);
  assert.equal(h.usageCalls(codexCreditsURL).length, 2);
});

test("R1: idle reuse preserves fableExcluded, keeps failure backoff intact, and leaves passive-only untouched", async () => {
  const proWithoutFableLimits = at => ({
    limits: [
      { kind: "session", group: "session", percent: 20, resets_at: iso(at + 4 * HOUR), scope: null },
      { kind: "weekly_all", group: "weekly", percent: 30, resets_at: iso(at + 5 * DAY), scope: null },
    ],
  });
  let counts = { success: 5, failed: 0 };
  const h = createHarness({
    files: () => [claudeRow("pro-idle", counts)],
    claudeUsage: at => envelope({ ...claudeUsagePayload(at), ...proWithoutFableLimits(at) }),
    profile: () => envelope(claudeProfile("claude_pro", "default_claude_ai")),
  });
  assert.equal(await h.read.fableExcluded(h.auth()), true);
  assert.equal(h.usageCalls().length, 1);

  // After 10m idle: entry cache expired, idle reuse returns last reading with fableExcluded=true and 0 upstream calls.
  h.advance(10 * MINUTE);
  assert.equal(await h.read.fableExcluded(h.auth()), true);
  assert.equal(h.usageCalls().length, 1);

  // Trigger a refresh failure via counter bump -> backoff applies and fableExcluded fails open even if counter returns.
  counts = { success: 6, failed: 0 };
  h.claudeUsage = () => envelope({}, 500);
  h.advance(5 * MINUTE);
  assert.equal(await h.read.fableExcluded(h.auth()), false);
  assert.equal(h.usageCalls().length, 2);

  // Even if CPA restarts and count happens to match 5 again while in backoff, backoff is NOT bypassed.
  counts = { success: 5, failed: 0 };
  h.advance(1 * MINUTE);
  assert.equal(await h.read.fableExcluded(h.auth()), false);
  assert.equal(h.usageCalls().length, 2);

  // Passive-only mode never makes upstream calls regardless of counter changes.
  const hPassive = createHarness({
    files: at => [claudeRow("passive-cred", { success: 1, failed: 0, quota: claudeSignals(at) })],
  });
  assert.equal((await hPassive.get({ usageMode: "passive-only" })).windows.length, 2);
  assert.equal(hPassive.apiCalls.length, 0);
});

test("R3: stagger is deterministic per (scope, auth_index), spans 27-30m, and applies to both idle and inventory refreshes", async () => {
  const ttls = [];
  for (let i = 0; i < 20; i++) {
    const auth_index = "cred-" + i;
    const ttl = await measureIdleTtl({ auth_index });
    assert.ok(ttl >= MIN_STAGGER_TTL && ttl <= MAX_STAGGER_TTL, `${auth_index} ttl=${ttl} out of [27m, 30m]`);
    ttls.push(ttl);
  }
  // Deterministic across fresh instances.
  assert.equal(await measureIdleTtl({ auth_index: "cred-0" }), ttls[0]);
  assert.equal(await measureIdleTtl({ auth_index: "cred-7" }), ttls[7]);

  // Well spread across the 3-minute band (not clustered).
  assert.ok(new Set(ttls).size >= 18, "staggers should be distinct across credentials");
  assert.ok(Math.min(...ttls) < 28 * MINUTE, "lower third of 27-30m should be populated");
  assert.ok(Math.max(...ttls) > 29 * MINUTE, "upper third of 27-30m should be populated");

  // Changing management scope (key or URL) changes stagger for the same auth_index.
  const altKeyTtl = await measureIdleTtl({ auth_index: "cred-0", extraMeta: { managementKey: "other-mgmt-key" } });
  const altUrlTtl = await measureIdleTtl({ auth_index: "cred-0", extraMeta: { managementURL: "https://other.example.invalid/v8/management" } });
  assert.ok(altKeyTtl !== ttls[0] || altUrlTtl !== ttls[0], "scope must influence stagger");

  // Passive-signal inventory refresh (Claude and Codex) uses the exact same staggered TTL.
  const claudePassiveTtl = await measureIdleTtl({ auth_index: "cred-0", provider: "claude", withSignals: true });
  assert.equal(claudePassiveTtl, ttls[0], "Claude inventoryTtl must match idleTtl for the same credential");
  const codexIdleTtl = await measureIdleTtl({ auth_index: "cred-0", provider: "codex", withSignals: false });
  const codexPassiveTtl = await measureIdleTtl({ auth_index: "cred-0", provider: "codex", withSignals: true });
  assert.equal(codexPassiveTtl, codexIdleTtl, "Codex inventoryTtl must match idleTtl for the same credential");
});

test("R2: Claude and Codex upstream requests emit CPA v8.1.12 default User-Agents with all other headers unchanged", async () => {
  // Claude: cedar_ember usage, plain fallback usage, and profile all use CLAUDE_UA.
  const hClaude = createHarness({
    files: () => [claudeRow("ua-claude")],
    claudeUsage: () => envelope({}, 403),
    claudePlainUsage: at => envelope(claudeUsagePayload(at)),
    profile: () => envelope(claudeProfile("claude_pro", "default_claude_ai")),
  });
  await hClaude.get();
  assert.equal(hClaude.apiCalls.length, 3);
  for (const call of hClaude.apiCalls) {
    assert.deepEqual(call.header, {
      Authorization: "Bearer $TOKEN$",
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": CLAUDE_UA,
      Accept: "application/json",
    });
  }

  // Codex: wham/usage and rate-limit-reset-credits both use CODEX_UA with existing headers intact.
  const hCodex = createHarness({
    files: () => [codexRow("ua-codex")],
  });
  await hCodex.get();
  assert.equal(hCodex.apiCalls.length, 2);
  assert.deepEqual(hCodex.apiCalls[0].header, {
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "User-Agent": CODEX_UA,
    "Chatgpt-Account-Id": "fictional-workspace",
  });
  assert.deepEqual(hCodex.apiCalls[1].header, {
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "User-Agent": CODEX_UA,
    "Chatgpt-Account-Id": "fictional-workspace",
    Accept: "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
  });
});

test("R1+R2 end-to-end with mock-cpa.mjs: updated Claude UA succeeds and unchanged counters skip upstream calls", async t => {
  const files = [{ provider: "claude", disabled: false, auth_index: "index-one", name: "one", label: "First", success: 3, failed: 0 }];
  const mock = await createMockCPA(0, { files });
  t.after(async () => {
    mock.server.closeAllConnections();
    await new Promise(resolve => mock.server.close(resolve));
  });
  let clock = Date.now();
  const usage = _internal.createUsage({ now: () => clock });
  const getAuth = () => ({
    type: "api",
    key: "test-biz-key-sandbox",
    metadata: { baseURL: mock.origin, managementKey: "test-mgmt-key-LEAKCHECK" },
  });
  const first = await usage(getAuth);
  assert.equal(first.error, undefined);
  assert.equal(first.windows[0].used, 25);
  const apiCallsAfterFirst = mock.state.requests.filter(r => r.path === "/v8/management/requests/api-call");
  assert.ok(apiCallsAfterFirst.every(r => r.body.header["User-Agent"] === CLAUDE_UA));
  const initialCount = apiCallsAfterFirst.length;

  // 10m later with unchanged counters: /credentials is queried, /requests/api-call is not.
  clock += 10 * MINUTE;
  const reused = await usage(getAuth);
  assert.equal(reused.windows[0].used, 25);
  assert.equal(mock.state.requests.filter(r => r.path === "/v8/management/requests/api-call").length, initialCount);

  // Bump counter and advance 5m: refreshes immediately.
  mock.state.files = [{ ...files[0], success: 4 }];
  mock.state.used = 60;
  clock += 5 * MINUTE;
  const refreshed = await usage(getAuth);
  assert.equal(refreshed.windows[0].used, 60);
  assert.ok(mock.state.requests.filter(r => r.path === "/v8/management/requests/api-call").length > initialCount);
});
