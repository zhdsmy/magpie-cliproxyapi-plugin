import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import plugin, { _internal } from "../index.ts";
import { claudeCredentialPlan } from "../src/adapters/claude.ts";

const baseURL = "https://cpa.example.invalid";
const bizKey = "test-biz-key-tier-LEAKCHECK";
const managementKey = "test-mgmt-key-tier-LEAKCHECK";
const usageURL = "https://api.anthropic.com/api/oauth/usage";
const profileURL = "https://api.anthropic.com/api/oauth/profile";
const start = Date.parse("2026-11-03T20:00:00Z");

const claudeRow = (auth_index = "claude-one", label = "First", extra = {}) => ({
  provider: "claude",
  disabled: false,
  auth_index,
  name: auth_index,
  label,
  ...extra,
});

const codexRow = (auth_index = "codex-one", label = "CodexOne", extra = {}) => ({
  provider: "codex",
  disabled: false,
  auth_index,
  name: auth_index,
  label,
  ...extra,
});

const claudeSignals = (at, five = "0.35", week = "0.62") => ({
  observed_at: new Date(at).toISOString(),
  signals: {
    "Anthropic-Ratelimit-Unified-5h-Utilization": five,
    "Anthropic-Ratelimit-Unified-5h-Reset": String((at + 3_600_000) / 1000),
    "Anthropic-Ratelimit-Unified-7d-Utilization": week,
    "Anthropic-Ratelimit-Unified-7d-Reset": String((at + 7 * 86_400_000) / 1000),
  },
});

const codexSignals = (at, planType = "plus") => ({
  observed_at: new Date(at).toISOString(),
  signals: {
    "X-Codex-Primary-Used-Percent": "18",
    "X-Codex-Primary-Window-Minutes": "300",
    "X-Codex-Primary-Reset-At": String((at + 3_600_000) / 1000),
    "X-Codex-Secondary-Used-Percent": "44",
    "X-Codex-Secondary-Window-Minutes": "10080",
    "X-Codex-Secondary-Reset-After-Seconds": "7200",
    ...(planType ? { "X-Codex-Plan-Type": planType } : {}),
  },
});

const envelope = (body, status_code = 200, header) => ({
  status_code,
  body: typeof body === "string" ? body : JSON.stringify(body),
  ...(header ? { header } : {}),
});

const activeUsage = (at, extra = {}) => ({
  five_hour: { utilization: 10, resets_at: new Date(at + 3_600_000).toISOString() },
  seven_day: { utilization: 20, resets_at: new Date(at + 7 * 86_400_000).toISOString() },
  ...extra,
});

const sessionLimits = (at, ...scoped) => ({
  limits: [
    { kind: "session", group: "session", percent: 10, resets_at: new Date(at + 3_600_000).toISOString(), scope: null },
    { kind: "weekly_all", group: "weekly", percent: 20, resets_at: new Date(at + 7 * 86_400_000).toISOString(), scope: null },
    ...scoped.map(([name, percent]) => ({
      kind: "weekly_scoped",
      group: "weekly",
      percent,
      resets_at: new Date(at + 7 * 86_400_000).toISOString(),
      scope: { model: { id: null, display_name: name }, surface: null },
    })),
  ],
});

const profilePayload = (organization_type, rate_limit_tier, extra = {}) => ({
  organization: {
    organization_type,
    rate_limit_tier,
    claude_code_trial_ends_at: null,
    ...extra,
  },
});

function harness({ files, usages = {}, plainUsages, profiles = {}, adapters, onRequest } = {}) {
  let clock = start;
  const h = {
    files: files ?? [claudeRow("claude-one", "First")],
    usages,
    plainUsages,
    profiles,
    requests: [],
    advance: ms => { clock += ms; },
    now: () => clock,
  };
  const pick = (table, index, fallback) =>
    typeof table === "function" ? table(index, clock) : table?.[index] ?? table?.["*"] ?? fallback;

  h.usage = _internal.createUsage({
    now: () => clock,
    ...(adapters ? { adapters } : {}),
    request: async (url, init) => {
      const href = String(url);
      const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
      h.requests.push({ at: clock, method: init?.method ?? "GET", url: href, body: parsedBody });
      if (onRequest) {
        const override = await onRequest(href, init, parsedBody, h);
        if (override !== undefined) return override;
      }
      if (href.endsWith("/credentials")) {
        return Response.json({ files: typeof h.files === "function" ? h.files(clock) : h.files });
      }
      if (href.endsWith("/requests/api-call")) {
        if (parsedBody.url === profileURL) {
          return Response.json(pick(h.profiles, parsedBody.auth_index, envelope({}, 403)));
        }
        if (parsedBody.url === usageURL && h.plainUsages) {
          return Response.json(pick(h.plainUsages, parsedBody.auth_index, envelope(activeUsage(clock))));
        }
        return Response.json(pick(h.usages, parsedBody.auth_index, envelope(activeUsage(clock))));
      }
      return new Response("not found", { status: 404 });
    },
  });
  h.auth = (extra = {}) => ({ type: "api", key: bizKey, metadata: { baseURL, managementKey, ...extra } });
  h.get = (extra = {}) => h.usage(() => h.auth(extra));
  h.apiCalls = () => h.requests.filter(r => r.url.endsWith("/requests/api-call"));
  return h;
}

test("A1 & A2: CPA fields map all five Claude plans with the same rules as profile and reject invalid/unknown/non-claude inputs", async () => {
  const cases = [
    ["claude_pro", "default_claude_ai", "Pro"],
    ["claude_pro", undefined, "Pro"],
    ["claude_max", "default_claude_max_5x", "Max"],
    ["claude_max", "default_claude_max_20x", "Ultra"],
    ["claude_max", undefined, "Max"],
    ["claude_max", null, "Max"],
    ["claude_max", 20, "Max"],
    ["claude_max", ["20x"], "Max"],
    ["claude_team", "default_claude_team", "Team"],
    ["claude_enterprise", "default_claude_enterprise", "Enterprise"],
    ["claude_free", "default_claude_ai", undefined],
    ["unknown_org_SECRET", "default_claude_max_20x", undefined],
    ["", "default_claude_max_20x", undefined],
    ["  ", "default_claude_max_20x", undefined],
    [" claude_pro ", "default_claude_ai", undefined],
    [undefined, "default_claude_max_20x", undefined],
    [null, "default_claude_max_20x", undefined],
    [7, "20x", undefined],
    [true, "20x", undefined],
    [{}, "20x", undefined],
    [["claude_pro"], "default_claude_ai", undefined],
  ];

  for (const [organization_type, rate_limit_tier, expected] of cases) {
    // Passive-only path reads CPA fields directly.
    const hPassive = harness({
      files: [claudeRow("c1", "One", {
        quota: claudeSignals(start),
        organization_type,
        rate_limit_tier,
      })],
    });
    const passiveResult = await hPassive.get({ usageMode: "passive-only" });
    assert.equal(hPassive.apiCalls().length, 0);
    assert.equal(passiveResult.plan, expected, `passive ${String(organization_type)} / ${String(rate_limit_tier)}`);
    assert.equal(Object.hasOwn(passiveResult, "plan"), expected !== undefined);
    assert.ok(!JSON.stringify(passiveResult).includes("SECRET"));
    assert.ok(!JSON.stringify(passiveResult).includes("claude_"));
    assert.ok(!JSON.stringify(passiveResult).includes("default_"));

    // Auto mode with OAuth profile yields the exact same mapping (A2: single mapping rule).
    const hProfile = harness({
      files: [claudeRow("c1", "One")],
      profiles: { "*": envelope(profilePayload(organization_type, rate_limit_tier)) },
    });
    const profileResult = await hProfile.get();
    assert.equal(profileResult.plan, expected, `profile ${String(organization_type)} / ${String(rate_limit_tier)}`);
  }

  // Only top-level fields on Claude entries are read (nested organization object is ignored).
  const nested = harness({
    files: [claudeRow("c1", "One", {
      quota: claudeSignals(start),
      organization: { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" },
    })],
  });
  assert.equal((await nested.get({ usageMode: "passive-only" })).plan, undefined);

  // Non-claude entries never read Claude organization_type / rate_limit_tier.
  const codexWithClaudeFields = harness({
    files: [codexRow("cx1", "Cx", {
      quota: codexSignals(start, null),
      organization_type: "claude_max",
      rate_limit_tier: "default_claude_max_20x",
    })],
  });
  assert.equal((await codexWithClaudeFields.get({ usageMode: "passive-only" })).plan, undefined);
  assert.equal(claudeCredentialPlan({
    provider: "codex",
    disabled: false,
    organization_type: "claude_pro",
    rate_limit_tier: "default_claude_ai",
  }), undefined);
  assert.equal(claudeCredentialPlan({
    provider: undefined,
    disabled: false,
    organization_type: "claude_pro",
  }), undefined);
});

test("A3: removing CPA fields clears the CPA-derived plan on the next /credentials read across passive-only, active, fromPassive and cached paths", async () => {
  // 1) Passive-only path.
  const hPassive = harness({
    files: t => [claudeRow("c1", "One", {
      quota: claudeSignals(t),
      ...(hPassive.withPlan ? { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" } : {}),
    })],
  });
  hPassive.withPlan = true;
  assert.equal((await hPassive.get({ usageMode: "passive-only" })).plan, "Ultra");
  hPassive.withPlan = false;
  hPassive.advance(300_000);
  const passiveCleared = await hPassive.get({ usageMode: "passive-only" });
  assert.equal(passiveCleared.plan, undefined);
  assert.equal(Object.hasOwn(passiveCleared, "plan"), false);
  assert.equal(hPassive.apiCalls().length, 0);

  // 2) Auto active read path (profile 403).
  const hActive = harness({
    files: () => [claudeRow("c1", "One", hActive.withPlan
      ? { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" }
      : {})],
    profiles: { "*": envelope({}, 403) },
  });
  hActive.withPlan = true;
  assert.equal((await hActive.get()).plan, "Pro");
  hActive.withPlan = false;
  hActive.advance(300_000);
  const activeCleared = await hActive.get();
  assert.equal(activeCleared.plan, undefined);
  assert.equal(Object.hasOwn(activeCleared, "plan"), false);

  // 3) Auto fromPassive path (profile 403 + plain mode + fresh signals -> no active read on refresh).
  const hFromPassive = harness({
    files: t => [claudeRow("c1", "One", {
      quota: claudeSignals(t),
      ...(hFromPassive.withPlan ? { organization_type: "claude_team", rate_limit_tier: "default_claude_team" } : {}),
    })],
    usages: { "*": envelope({}, 403) }, // plain mode (inventory = false)
    plainUsages: { "*": envelope(activeUsage(start)) },
    profiles: { "*": envelope({}, 403) },
  });
  hFromPassive.withPlan = true;
  assert.equal((await hFromPassive.get()).plan, "Team");
  const apiCountAfterInitial = hFromPassive.apiCalls().length;
  hFromPassive.withPlan = false;
  hFromPassive.advance(300_000);
  const fromPassiveCleared = await hFromPassive.get();
  assert.equal(fromPassiveCleared.plan, undefined);
  assert.equal(hFromPassive.apiCalls().length, apiCountAfterInitial, "served from passive without active read");

  // 4) Auto cached return path (age < 300s, second selection after 15s LIST_TTL_MS re-reads /credentials).
  const hCached = harness({
    files: () => [claudeRow("c1", "One", hCached.withPlan
      ? { organization_type: "claude_enterprise", rate_limit_tier: "default_claude_enterprise" }
      : {})],
    profiles: { "*": envelope({}, 403) },
  });
  hCached.withPlan = true;
  assert.equal((await hCached.get()).plan, "Enterprise");
  const cachedApiCount = hCached.apiCalls().length;
  hCached.withPlan = false;
  hCached.advance(15_000); // LIST_TTL_MS elapsed, still well within 300s READ_TTL_MS
  const cachedCleared = await hCached.get({ credential: "c1" });
  assert.equal(cachedCleared.plan, undefined);
  assert.equal(hCached.apiCalls().length, cachedApiCount, "served from cached state.reading without active read");
});

test("B1: profile plan takes precedence over CPA fields across active read, cached return and fromPassive paths", async () => {
  // Profile says Max (5x), CPA says Ultra (20x) -> profile wins on every path.
  const h = harness({
    files: t => [claudeRow("c1", "One", {
      ...(h.includeSignals ? { quota: claudeSignals(t) } : {}),
      organization_type: "claude_max",
      rate_limit_tier: "default_claude_max_20x",
    })],
    usages: { "*": envelope({}, 403) }, // plain mode so fresh passive signals stay on fromPassive
    plainUsages: (_idx, t) => envelope(activeUsage(t)),
    profiles: { "*": envelope(profilePayload("claude_max", "default_claude_max_5x")) },
  });

  // Path 1: Active read.
  h.includeSignals = false;
  const activeRes = await h.get();
  assert.equal(activeRes.plan, "Max");
  const apiAfterActive = h.apiCalls().length;

  // Path 2: Cached return (age < READ_TTL_MS, different selection after LIST_TTL_MS, no signals).
  h.advance(15_000);
  const cachedRes = await h.get({ credential: "c1" });
  assert.equal(cachedRes.plan, "Max");
  assert.equal(h.apiCalls().length, apiAfterActive);

  // Path 3a: fromPassive (newer passive signal while age < READ_TTL_MS).
  h.includeSignals = true;
  h.advance(15_000);
  const newerPassiveRes = await h.get({ credential: "c1", modelRouting: "enabled" });
  assert.equal(newerPassiveRes.plan, "Max");
  assert.equal(h.apiCalls().length, apiAfterActive);

  // Path 3b: fromPassive (age >= READ_TTL_MS, !staleSide && !profileDue).
  h.advance(300_000);
  const afterTtlPassiveRes = await h.get();
  assert.equal(afterTtlPassiveRes.plan, "Max");
  assert.equal(h.apiCalls().length, apiAfterActive);
});

test("B2: Auto falls back to CPA plan when profile yields no plan across active read, fromPassive and cached return paths", async () => {
  // 1) Active read: refused (403), timeout/network error, 429, and unknown organization_type.
  for (const [label, opts] of [
    ["403 refused", { profiles: { "*": envelope({}, 403) } }],
    ["429 rate-limited", { profiles: { "*": envelope({}, 429) } }],
    ["unknown org type", { profiles: { "*": envelope(profilePayload("claude_free", "default_claude_ai")) } }],
    ["timeout error", {
      onRequest: async (_url, _init, body) => {
        if (body?.url === profileURL) throw new Error("timeout");
      },
    }],
  ]) {
    const h = harness({
      files: [claudeRow("c1", "One", { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" })],
      ...opts,
    });
    const res = await h.get();
    assert.equal(res.plan, "Ultra", `active fallback on ${label}`);
  }

  // 2) Cached return (age < READ_TTL_MS, profile refused on first selection, second selection reads cached reading).
  const hCached = harness({
    files: [claudeRow("c1", "One", { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" })],
    profiles: { "*": envelope({}, 403) },
  });
  assert.equal((await hCached.get()).plan, "Pro");
  const apiBeforeCached = hCached.apiCalls().length;
  hCached.advance(15_000);
  assert.equal((await hCached.get({ credential: "c1" })).plan, "Pro");
  assert.equal(hCached.apiCalls().length, apiBeforeCached);

  // 3a) fromPassive after profile never succeeded (first active usage read fails 500 -> falls back to passive).
  const hNeverSucceeded = harness({
    files: t => [claudeRow("c1", "One", {
      quota: claudeSignals(t),
      organization_type: "claude_team",
      rate_limit_tier: "default_claude_team",
    })],
    usages: { "*": envelope({}, 500) },
  });
  const firstFallback = await hNeverSucceeded.get();
  assert.equal(firstFallback.plan, "Team");
  assert.equal(firstFallback.windows.length, 2);
  // Still in upstream backoff (t < retryAt) -> served directly by fromPassive with CPA plan.
  const apiAfterFail = hNeverSucceeded.apiCalls().length;
  hNeverSucceeded.advance(15_000);
  const backoffFallback = await hNeverSucceeded.get({ credential: "c1" });
  assert.equal(backoffFallback.plan, "Team");
  assert.equal(hNeverSucceeded.apiCalls().length, apiAfterFail);

  // 3b) fromPassive after profile refused (plain mode + fresh passive signals after READ_TTL_MS).
  const hFromPassive = harness({
    files: t => [claudeRow("c1", "One", {
      quota: claudeSignals(t),
      organization_type: "claude_enterprise",
      rate_limit_tier: "default_claude_enterprise",
    })],
    usages: { "*": envelope({}, 403) },
    plainUsages: (_idx, t) => envelope(activeUsage(t)),
    profiles: { "*": envelope({}, 403) },
  });
  assert.equal((await hFromPassive.get()).plan, "Enterprise");
  const apiAfterInitial = hFromPassive.apiCalls().length;
  hFromPassive.advance(300_000);
  const passiveRefresh = await hFromPassive.get();
  assert.equal(passiveRefresh.plan, "Enterprise");
  assert.equal(hFromPassive.apiCalls().length, apiAfterInitial);

  // 4) Profile initially gave Max; 24h later profile returns 200 unknown -> falls back to CPA Pro;
  //    if instead profile returns 429 -> keeps profile's Max.
  const hUnknownNext = harness({
    files: [claudeRow("c1", "One", { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" })],
    profiles: { "*": envelope(profilePayload("claude_max", "default_claude_max_5x")) },
  });
  assert.equal((await hUnknownNext.get()).plan, "Max");
  hUnknownNext.profiles = { "*": envelope({}, 429) };
  hUnknownNext.advance(86_400_000);
  assert.equal((await hUnknownNext.get()).plan, "Max", "transient 429 retains profile plan");
  hUnknownNext.profiles = { "*": envelope(profilePayload("claude_free", "default_claude_ai")) };
  hUnknownNext.advance(1_800_000);
  assert.equal((await hUnknownNext.get()).plan, "Pro", "unknown profile plan falls back to CPA plan");
});

test("B3: request sequence (count, timing, payloads) is identical with and without CPA fields across active, cached and fromPassive paths", async () => {
  async function runScenario(withCpaFields, profileEnvelope) {
    const cpaExtra = withCpaFields
      ? { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" }
      : {};
    let withSignals = false;
    const h = harness({
      files: t => [claudeRow("c1", "One", {
        ...cpaExtra,
        ...(withSignals ? { quota: claudeSignals(t) } : {}),
      })],
      usages: { "*": envelope({}, 403) }, // plain mode so passive signals exercise fromPassive without 30m inventory churn
      plainUsages: (_idx, t) => envelope(activeUsage(t)),
      profiles: { "*": profileEnvelope },
    });

    // Step 1: Active read.
    const r1 = await h.get();
    // Step 2: Cached return (different selection after LIST_TTL_MS, still within READ_TTL_MS, no signals).
    h.advance(15_000);
    const r2 = await h.get({ credential: "c1" });
    // Step 3: fromPassive (newer passive signal within READ_TTL_MS).
    withSignals = true;
    h.advance(15_000);
    const r3 = await h.get({ credential: "c1", modelRouting: "enabled" });
    // Step 4: fromPassive (after READ_TTL_MS, before 24h profileDue).
    h.advance(300_000);
    const r4 = await h.get();
    // Step 5: Daily profileDue at 24h triggers active refresh (regardless of CPA fields).
    h.advance(86_400_000);
    const r5 = await h.get();

    return { requests: h.requests, results: [r1, r2, r3, r4, r5] };
  }

  // Case 1: Profile succeeds (Pro) -> requests AND results must be completely identical.
  const okWithout = await runScenario(false, envelope(profilePayload("claude_pro", "default_claude_ai")));
  const okWith = await runScenario(true, envelope(profilePayload("claude_pro", "default_claude_ai")));
  assert.deepEqual(okWith.requests, okWithout.requests);
  assert.deepEqual(okWith.results, okWithout.results);
  assert.ok(okWith.results.every(r => r.plan === "Pro"));

  // Case 2: Profile refused (403) -> requests must be completely identical; only display plan differs.
  const deniedWithout = await runScenario(false, envelope({}, 403));
  const deniedWith = await runScenario(true, envelope({}, 403));
  assert.deepEqual(deniedWith.requests, deniedWithout.requests);
  assert.ok(deniedWithout.results.every(r => r.plan === undefined));
  assert.ok(deniedWith.results.every(r => r.plan === "Ultra"));
  assert.ok(deniedWith.requests.filter(r => r.body?.url === profileURL).length === 2, "profile scheduled on day 0 and day 1");
});

test("B4: CPA Pro does not exclude Fable or emit 'Not in plan' when profile fails", async t => {
  const now = Date.now();
  const h = harness({
    files: [claudeRow("pro-cpa", "ProCPA", {
      organization_type: "claude_pro",
      rate_limit_tier: "default_claude_ai",
    })],
    usages: { "*": envelope(activeUsage(start, sessionLimits(start))) },
    profiles: { "*": envelope({}, 403) },
  });
  const reading = await h.get();
  assert.equal(reading.plan, "Pro", "CPA fallback still displays Pro");
  assert.deepEqual(reading.windows.map(w => w.name), ["5 hours", "7 days"], "no 'Not in plan' window from CPA plan");
  assert.equal(await h.usage.fableExcluded(h.auth()), false);

  // Full plugin().provider.models() keeps Fable models when only CPA claims Pro.
  const mockedFetch = t.mock.method(globalThis, "fetch", async (input, init) => {
    const href = String(input);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (href.endsWith("/v1/models")) {
      return Response.json({
        object: "list",
        data: [
          { id: "claude-sonnet-4-6", object: "model", owned_by: "anthropic" },
          { id: "claude-fable-5", object: "model", owned_by: "anthropic" },
        ],
      });
    }
    if (href.includes("/routing/model-definitions/")) return Response.json({ models: [] });
    if (href.endsWith("/credentials")) {
      return Response.json({
        files: [claudeRow("pro-cpa", "ProCPA", {
          organization_type: "claude_pro",
          rate_limit_tier: "default_claude_ai",
        })],
      });
    }
    if (href.endsWith("/requests/api-call")) {
      if (body.url === profileURL) return Response.json(envelope({}, 403));
      return Response.json(envelope(activeUsage(now, sessionLimits(now))));
    }
    throw new Error("Unexpected fetch: " + href);
  });
  try {
    const instance = await plugin();
    const auth = { type: "api", key: bizKey, metadata: { baseURL, managementKey } };
    const models = await instance.provider.models({}, { auth });
    assert.deepEqual(Object.keys(models), ["claude-sonnet-4-6", "claude-fable-5"]);
    const quota = await instance.auth.usage(() => auth);
    assert.equal(quota.plan, "Pro");
    assert.equal(quota.windows.length, 2);
  } finally {
    mockedFetch.mock.restore();
  }
});

test("B5: trial until comes only from profile, never from CPA credential fields", async () => {
  const futureTrial = new Date(start + 10 * 86_400_000).toISOString();
  const cpaTrial = new Date(start + 20 * 86_400_000).toISOString();

  // CPA carries a claude_code_trial_ends_at field; plugin must ignore it in both modes.
  const hRefused = harness({
    files: [claudeRow("c1", "One", {
      quota: claudeSignals(start),
      organization_type: "claude_pro",
      rate_limit_tier: "default_claude_ai",
      claude_code_trial_ends_at: cpaTrial,
    })],
    profiles: { "*": envelope({}, 403) },
  });
  const passiveRes = await hRefused.get({ usageMode: "passive-only" });
  assert.equal(passiveRes.plan, "Pro");
  assert.equal(passiveRes.until, undefined);
  const autoRefused = await hRefused.get();
  assert.equal(autoRefused.plan, "Pro");
  assert.equal(autoRefused.until, undefined);

  // Profile supplies until; switching to passive-only omits it.
  const hProfile = harness({
    files: [claudeRow("c1", "One", {
      quota: claudeSignals(start),
      organization_type: "claude_max",
      rate_limit_tier: "default_claude_max_5x",
      claude_code_trial_ends_at: cpaTrial,
    })],
    profiles: { "*": envelope(profilePayload("claude_pro", "default_claude_ai", { claude_code_trial_ends_at: futureTrial })) },
  });
  const autoOk = await hProfile.get();
  assert.equal(autoOk.plan, "Pro");
  assert.equal(autoOk.until, futureTrial);
  const switchedPassive = await hProfile.get({ usageMode: "passive-only" });
  assert.equal(switchedPassive.plan, "Max");
  assert.equal(switchedPassive.until, undefined);
});

test("C1-C4: Passive only shows CPA plan with 0 api-calls, keeps error without signals, pools plans and stays isolated from Auto cache", async () => {
  // C1: Single credential with signals + CPA fields -> shows plan, 0 api-calls.
  const hOne = harness({
    files: [claudeRow("c1", "One", {
      quota: claudeSignals(start - 10_000),
      organization_type: "claude_pro",
      rate_limit_tier: "default_claude_ai",
    })],
  });
  const oneRes = await hOne.get({ usageMode: "passive-only" });
  assert.equal(hOne.apiCalls().length, 0);
  assert.equal(oneRes.plan, "Pro");
  assert.equal(oneRes.until, undefined);
  assert.equal(oneRes.resets, undefined);
  assert.deepEqual(oneRes.windows.map(w => [w.name, w.used]), [["5 hours", 35], ["7 days", 62]]);

  // C2: No passive signals (or stale/partial) with CPA fields -> exact same error, no windows, no plan, never 0%.
  for (const quota of [undefined, claudeSignals(start - 300_001)]) {
    const hNoSig = harness({
      files: [claudeRow("c1", "One", {
        ...(quota ? { quota } : {}),
        organization_type: "claude_max",
        rate_limit_tier: "default_claude_max_20x",
      })],
    });
    const errRes = await hNoSig.get({ usageMode: "passive-only" });
    assert.equal(hNoSig.apiCalls().length, 0);
    assert.deepEqual(errRes, { error: "No recent passive quota signals from CPA", signIn: "kept" });
    assert.equal(errRes.plan, undefined);
    assert.equal(errRes.windows, undefined);
  }

  // C3: Multi-credential pool merging in Passive only.
  const proX2 = harness({
    files: [
      claudeRow("c1", "One", { quota: claudeSignals(start), organization_type: "claude_pro" }),
      claudeRow("c2", "Two", { quota: claudeSignals(start), organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" }),
    ],
  });
  const proX2Res = await proX2.get({ usageMode: "passive-only" });
  assert.equal(proX2.apiCalls().length, 0);
  assert.equal(proX2Res.plan, "Pro x 2");

  const mixedClaude = harness({
    files: [
      claudeRow("c1", "One", { quota: claudeSignals(start), organization_type: "claude_pro" }),
      claudeRow("c2", "Two", { quota: claudeSignals(start), organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" }),
    ],
  });
  const mixedRes = await mixedClaude.get({ usageMode: "passive-only" });
  assert.equal(mixedClaude.apiCalls().length, 0);
  assert.equal(mixedRes.plan, "Mixed (2)");

  const partialKnown = harness({
    files: [
      claudeRow("c1", "One", { quota: claudeSignals(start), organization_type: "claude_pro" }),
      claudeRow("c2", "Two", { quota: claudeSignals(start) }),
    ],
  });
  assert.equal((await partialKnown.get({ usageMode: "passive-only" })).plan, "Mixed (2)");
  assert.equal(partialKnown.apiCalls().length, 0);

  const mixedProvider = harness({
    files: [
      claudeRow("c1", "One", { quota: claudeSignals(start), organization_type: "claude_pro" }),
      codexRow("cx1", "Cx", { quota: codexSignals(start, "plus") }),
    ],
  });
  assert.equal((await mixedProvider.get({ usageMode: "passive-only" })).plan, "Mixed (2)");
  assert.equal(mixedProvider.apiCalls().length, 0);

  // Pool where one Claude Pro has signals and the other Claude Pro is idle -> Pro x 2 with unavailable row, 0 api-calls.
  const oneIdle = harness({
    files: [
      claudeRow("c1", "Fresh", { quota: claudeSignals(start), organization_type: "claude_pro" }),
      claudeRow("c2", "Idle", { organization_type: "claude_pro" }),
    ],
  });
  const oneIdleRes = await oneIdle.get({ usageMode: "passive-only" });
  assert.equal(oneIdle.apiCalls().length, 0);
  assert.equal(oneIdleRes.plan, "Pro x 2");
  assert.equal(oneIdleRes.windows.length, 3);
  assert.deepEqual(oneIdleRes.windows[2], {
    name: "Claude Idle",
    display: "Quota unavailable; check credential in CPA",
    aside: true,
  });

  // Pool where all credentials are idle despite having CPA plans -> error, no windows, no plan.
  const allIdle = harness({
    files: [
      claudeRow("c1", "Idle1", { organization_type: "claude_pro" }),
      claudeRow("c2", "Idle2", { organization_type: "claude_pro" }),
    ],
  });
  const allIdleRes = await allIdle.get({ usageMode: "passive-only" });
  assert.equal(allIdle.apiCalls().length, 0);
  assert.deepEqual(allIdleRes, { error: "No recent passive quota signals from CPA", signIn: "kept" });

  // C4: Switching Auto <-> Passive-only never reuses the other mode's cached reading.
  const switchHarness = harness({
    files: t => [claudeRow("c1", "One", {
      quota: claudeSignals(t),
      organization_type: "claude_max",
      rate_limit_tier: "default_claude_max_5x",
    })],
    profiles: { "*": envelope(profilePayload("claude_pro", "default_claude_ai")) },
  });
  const autoFirst = await switchHarness.get();
  assert.equal(autoFirst.plan, "Pro");
  const apiAfterAuto = switchHarness.apiCalls().length;
  const passiveAfterAuto = await switchHarness.get({ usageMode: "passive-only" });
  assert.equal(switchHarness.apiCalls().length, apiAfterAuto);
  assert.equal(passiveAfterAuto.plan, "Max");
});

test("Auto pool: CPA fallback keeps pool plan across transient failure and clears when CPA removes fields", async () => {
  let cpaA = { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" };
  let cpaB = { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" };
  const h = harness({
    files: () => [claudeRow("a", "La", cpaA), claudeRow("b", "Lb", cpaB)],
    profiles: { "*": envelope({}, 403) },
  });
  assert.equal((await h.get()).plan, "Max x 2");

  // Transient 500 on b while CPA still reports claude_max -> pool stays Max x 2 instead of flickering to Mixed.
  h.usages = { a: envelope(activeUsage(start + 300_000)), b: envelope({}, 500) };
  h.advance(300_000);
  const partialFail = await h.get();
  assert.equal(partialFail.plan, "Max x 2");

  // CPA removes fields on b -> pool immediately reflects Mixed (2); removing on both clears plan.
  cpaB = {};
  h.usages = { a: envelope(activeUsage(start + 600_000)), b: envelope(activeUsage(start + 600_000)) };
  h.advance(300_000);
  assert.equal((await h.get()).plan, "Mixed (2)");

  cpaA = {};
  h.advance(300_000);
  const allCleared = await h.get();
  assert.equal(allCleared.plan, undefined);
  assert.equal(Object.hasOwn(allCleared, "plan"), false);
});

test("CPA v8.1.12 captured credentials fixture matches plugin parsing in Passive only and Auto modes without leaking emails", async () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/cpa-v8.1.12-credentials.json", import.meta.url), "utf8"),
  );
  const plainEntry = fixture.files.find(f => f.name === "claude-fictional-plain.json");
  const ultraEntry = fixture.files.find(f => f.name === "claude-fictional-ultra.json");
  assert.ok(plainEntry && ultraEntry);

  // Raw CPA fixture has empty quota.signals ({}) -> Passive only reports the existing error, no plan.
  const hEmptySignals = harness({ files: [ultraEntry] });
  assert.deepEqual(await hEmptySignals.get({ usageMode: "passive-only" }), {
    error: "No recent passive quota signals from CPA",
    signIn: "kept",
  });
  assert.equal(hEmptySignals.apiCalls().length, 0);

  // With fresh passive signals on the real CPA v8.1.12 shape -> Ultra plan, 0 api-calls, no email/path leak.
  const withSignals = fixture.files.map(entry => ({ ...entry, quota: claudeSignals(start) }));
  const hPassiveSingle = harness({ files: [withSignals[1]] });
  const passiveUltra = await hPassiveSingle.get({ usageMode: "passive-only" });
  assert.equal(passiveUltra.plan, "Ultra");
  assert.equal(hPassiveSingle.apiCalls().length, 0);
  assert.ok(!JSON.stringify(passiveUltra).includes("@"));
  assert.ok(!JSON.stringify(passiveUltra).includes("/work/"));
  assert.ok(!JSON.stringify(passiveUltra).includes("claude_max"));

  // Full 2-entry fixture (plain + ultra) -> Mixed (2) in Passive only, and Auto fallback selects Ultra for ultraEntry.
  const hPassivePool = harness({ files: withSignals });
  const poolPassive = await hPassivePool.get({ usageMode: "passive-only" });
  assert.equal(poolPassive.plan, "Mixed (2)");
  assert.equal(hPassivePool.apiCalls().length, 0);
  assert.ok(!JSON.stringify(poolPassive).includes("@"));
  assert.ok(poolPassive.windows.some(w => w.name === "5 hours (Claude c6d31a34)"));

  const hAuto = harness({ files: fixture.files, profiles: { "*": envelope({}, 403) } });
  const autoUltra = await hAuto.get({ credential: ultraEntry.auth_index });
  assert.equal(autoUltra.plan, "Ultra");
  assert.ok(!JSON.stringify(autoUltra).includes("@"));
  const autoPlain = await hAuto.get({ credential: plainEntry.auth_index });
  assert.equal(autoPlain.plan, undefined);
});
