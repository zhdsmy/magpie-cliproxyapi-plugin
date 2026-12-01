import assert from "node:assert/strict";
import test from "node:test";
import plugin, { _internal } from "../index.mjs";

const baseURL = "https://cpa.example.invalid";
const bizKey = "test-biz-key-passive-LEAKCHECK";
const managementKey = "test-mgmt-key-passive-LEAKCHECK";
const profileURL = "https://api.anthropic.com/api/oauth/profile";
const start = Date.parse("2026-11-03T20:00:00Z");

const claudeRow = (auth_index = "claude-one", label = "First", quota) => ({
  provider: "claude", disabled: false, auth_index, name: auth_index, label, ...(quota ? { quota } : {}),
});
const codexRow = (auth_index = "codex-one", label = "CodexOne", quota) => ({
  provider: "codex", disabled: false, auth_index, name: auth_index, label, ...(quota ? { quota } : {}),
});
const claudeSignals = (at, five = "0.35", week = "0.62") => ({
  observed_at: new Date(at).toISOString(),
  signals: {
    "Anthropic-Ratelimit-Unified-5h-Utilization": five,
    "Anthropic-Ratelimit-Unified-5h-Reset": String((at + 3_600_000) / 1000),
    "Anthropic-Ratelimit-Unified-7d-Utilization": week,
    "Anthropic-Ratelimit-Unified-7d-Reset": String((at + 86_400_000) / 1000),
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
const activeClaudeUsage = at => ({
  five_hour: { utilization: 10, resets_at: new Date(at + 3_600_000).toISOString() },
  seven_day: { utilization: 20, resets_at: new Date(at + 86_400_000).toISOString() },
  limits: [
    { kind: "session", group: "session", percent: 10, resets_at: new Date(at + 3_600_000).toISOString(), scope: null },
    { kind: "weekly_all", group: "weekly", percent: 20, resets_at: new Date(at + 86_400_000).toISOString(), scope: null },
    { kind: "weekly_scoped", group: "weekly", percent: 12, resets_at: new Date(at + 86_400_000).toISOString(),
      scope: { model: { id: null, display_name: "Sonnet" }, surface: null } },
  ],
  extra_usage: { is_enabled: true, utilization: 15 },
  cedar_ember: { eligible: true, grants: [
    { id: "grant-1", resets_left: 1, resets_total: 1, type: "weekly", ends_at: new Date(at + 604_800_000).toISOString() },
  ] },
});
const activeCodexUsage = at => ({
  plan_type: "pro",
  rate_limit: {
    primary_window: { used_percent: 11, limit_window_seconds: 18000, reset_at: (at + 3_600_000) / 1000 },
    secondary_window: { used_percent: 22, limit_window_seconds: 604800, reset_at: (at + 86_400_000) / 1000 },
  },
  rate_limit_reset_credits: {
    available_count: 1,
    credits: [{ id: "cx-card", status: "available", reset_type: "codex_rate_limits",
      expires_at: new Date(at + 604_800_000).toISOString() }],
  },
});
const proProfile = at => ({
  organization: {
    organization_type: "claude_pro",
    rate_limit_tier: "default_claude_ai",
    claude_code_trial_ends_at: new Date(at + 604_800_000).toISOString(),
  },
});

function harness({ files, credentialModels, adapters, onRequest } = {}) {
  let clock = start;
  const h = {
    files: files ?? [claudeRow("claude-one", "First", claudeSignals(start))],
    credentialModels: credentialModels ?? {},
    calls: [],
    advance: ms => { clock += ms; },
    now: () => clock,
  };
  h.usage = _internal.createUsage({
    now: () => clock,
    ...(adapters ? { adapters } : {}),
    request: async (url, init) => {
      h.calls.push({ url: String(url), init });
      if (onRequest) {
        const override = await onRequest(String(url), init, h);
        if (override) return override;
      }
      if (url.endsWith("/credentials")) {
        return Response.json({ files: typeof h.files === "function" ? h.files(clock) : h.files });
      }
      if (url.includes("/credentials/models?")) {
        const name = new URL(url).searchParams.get("name");
        return Response.json({ models: (h.credentialModels[name] ?? []).map(id => ({ id })) });
      }
      if (url.endsWith("/requests/api-call")) {
        const body = JSON.parse(init.body);
        if (body.url === profileURL) return Response.json({ status_code: 200, body: JSON.stringify(proProfile(clock)) });
        if (body.url.endsWith("/rate-limit-reset-credits")) {
          return Response.json({ status_code: 200, body: JSON.stringify(activeCodexUsage(clock).rate_limit_reset_credits) });
        }
        if (body.url.includes("chatgpt.com")) return Response.json({ status_code: 200, body: JSON.stringify(activeCodexUsage(clock)) });
        return Response.json({ status_code: 200, body: JSON.stringify(activeClaudeUsage(clock)) });
      }
      return new Response("not found", { status: 404 });
    },
  });
  h.auth = (extra = {}) => ({ type: "api", key: bizKey, metadata: { baseURL, managementKey, ...extra } });
  h.get = (extra = {}) => h.usage(() => h.auth(extra));
  h.apiCalls = () => h.calls.filter(c => c.url.endsWith("/requests/api-call"));
  return h;
}

test("usageMode prompt defaults to auto and authorize persists only passive-only", async () => {
  const method = (await plugin()).auth.methods[0];
  const prompt = method.prompts.find(p => p.key === "usageMode");
  assert.equal(prompt.type, "select");
  assert.equal(prompt.options[0].value, "auto");
  assert.match(prompt.options[0].label, /\(default\)/);
  assert.equal(prompt.options[1].value, "passive-only");

  for (const usageMode of [undefined, "auto", "invalid", true]) {
    const result = await method.authorize({ baseURL, businessKey: bizKey, usageMode });
    assert.equal(result.type, "success");
    assert.equal(Object.hasOwn(result.metadata, "usageMode"), false);
  }
  const passive = await method.authorize({ baseURL, businessKey: bizKey, usageMode: "passive-only" });
  assert.equal(passive.type, "success");
  assert.equal(passive.metadata.usageMode, "passive-only");
});

test("passive-only reads Claude and Codex passive signals with zero api-call requests", async () => {
  const hClaude = harness({ files: [claudeRow("claude-one", "First", claudeSignals(start - 30_000))] });
  const claudeResult = await hClaude.get({ usageMode: "passive-only" });
  assert.equal(hClaude.apiCalls().length, 0);
  assert.equal(hClaude.calls.filter(c => c.url.endsWith("/credentials")).length, 1);
  assert.deepEqual(claudeResult, {
    signIn: "kept",
    windows: [
      { name: "5 hours", used: 35, span: 18000, resetsAt: new Date(start - 30_000 + 3_600_000).toISOString() },
      { name: "7 days", used: 62, span: 604800, resetsAt: new Date(start - 30_000 + 86_400_000).toISOString() },
    ],
  });
  assert.equal(claudeResult.plan, undefined);
  assert.equal(claudeResult.resets, undefined);
  assert.equal(claudeResult.until, undefined);

  const hCodex = harness({ files: [codexRow("codex-one", "Cx", codexSignals(start - 10_000, "plus"))] });
  const codexResult = await hCodex.get({ usageMode: "passive-only" });
  assert.equal(hCodex.apiCalls().length, 0);
  assert.equal(codexResult.plan, "plus");
  assert.equal(codexResult.resets, undefined);
  assert.deepEqual(codexResult.windows.map(w => [w.name, w.used, w.span]), [
    ["5 hours", 18, 18000],
    ["7 days", 44, 604800],
  ]);
});

test("passive-only never substitutes 0% when signals are absent, stale, partial or malformed", async () => {
  const invalidQuotas = [
    undefined,
    claudeSignals(start - 300_001),
    claudeSignals(start + 60_001),
    { observed_at: new Date(start).toISOString(), signals: { "Anthropic-Ratelimit-Unified-5h-Utilization": "0.1" } },
    { observed_at: "not-a-date", signals: {} },
  ];
  for (const quota of invalidQuotas) {
    const h = harness({ files: [claudeRow("c1", "One", quota)] });
    const result = await h.get({ usageMode: "passive-only" });
    assert.equal(h.apiCalls().length, 0);
    assert.equal(result.signIn, "kept");
    assert.equal(typeof result.error, "string");
    assert.equal(result.windows, undefined);
    assert.ok(!JSON.stringify(result).includes(managementKey));
  }

  // Multi-credential pool: one with fresh passive signals, one without -> text aside row, never 0%.
  const pool = harness({ files: [
    claudeRow("c1", "Fresh", claudeSignals(start)),
    claudeRow("c2", "Idle"),
  ] });
  const poolResult = await pool.get({ usageMode: "passive-only" });
  assert.equal(pool.apiCalls().length, 0);
  assert.equal(poolResult.error, undefined);
  assert.equal(poolResult.windows.length, 3);
  assert.deepEqual(poolResult.windows[2], {
    name: "Claude Idle", display: "Quota unavailable; check credential in CPA", aside: true,
  });
  assert.equal(Object.hasOwn(poolResult.windows[2], "used"), false);

  // Pool where every credential lacks passive signals -> overall error, no windows.
  const emptyPool = harness({ files: [claudeRow("c1", "Idle1"), codexRow("x1", "Idle2")] });
  const emptyResult = await emptyPool.get({ usageMode: "passive-only" });
  assert.equal(emptyPool.apiCalls().length, 0);
  assert.equal(typeof emptyResult.error, "string");
  assert.equal(emptyResult.windows, undefined);

  // Once a passive reading ages out and CPA has no fresh signal, it clears instead of faking 0%.
  const aging = harness({ files: [claudeRow("c1", "One", claudeSignals(start))] });
  assert.equal((await aging.get({ usageMode: "passive-only" })).windows[0].used, 35);
  aging.advance(300_001);
  const expired = await aging.get({ usageMode: "passive-only" });
  assert.equal(aging.apiCalls().length, 0);
  assert.equal(typeof expired.error, "string");
  assert.equal(expired.windows, undefined);

  // Adapter without passive() fails cleanly without calling api-call.
  const noPassive = harness({
    adapters: { custom: { read: async () => { throw new Error("must not call read"); } } },
    files: [{ provider: "custom", disabled: false, auth_index: "x1", name: "x1" }],
  });
  const customResult = await noPassive.get({ usageMode: "passive-only" });
  assert.equal(noPassive.apiCalls().length, 0);
  assert.equal(typeof customResult.error, "string");
  assert.equal(customResult.windows, undefined);
});

test("passive-only suppresses fableExcluded and makes zero api-call requests from fableExcluded and models()", async t => {
  const now = Date.now();
  const h = harness({ files: [claudeRow("pro-1", "Pro", claudeSignals(now))] });
  assert.equal(await h.usage.fableExcluded(h.auth({ usageMode: "passive-only" })), false);
  assert.equal(h.calls.length, 0);

  // Full plugin().provider.models() with Fable models + managementKey + passive-only:
  // management model-definitions still run, Fable models stay listed, 0 api-call requests.
  const calls = [];
  const mockedFetch = t.mock.method(globalThis, "fetch", async (url, init) => {
    const href = String(url);
    calls.push({ url: href, init });
    if (href.includes("/routing/model-definitions/")) {
      return Response.json({ models: [{ id: "claude-fable-5", thinking: { levels: ["low", "high"] } }] });
    }
    if (href.endsWith("/v1/models")) {
      return Response.json({
        object: "list",
        data: [
          { id: "claude-sonnet-4-6", object: "model", owned_by: "anthropic" },
          { id: "claude-fable-5", object: "model", owned_by: "anthropic" },
          { id: "claude-fable-5-dd-cloaked", object: "model", owned_by: "anthropic" },
        ],
      });
    }
    if (href.endsWith("/credentials")) {
      return Response.json({ files: [claudeRow("pro-1", "Pro", claudeSignals(now))] });
    }
    if (href.endsWith("/requests/api-call")) {
      throw new Error("unexpected api-call in passive-only mode");
    }
    return new Response("not found", { status: 404 });
  });
  try {
    const instance = await plugin();
    const passiveAuth = { type: "api", key: bizKey, metadata: { baseURL, managementKey, usageMode: "passive-only" } };
    const models = await instance.provider.models({}, { auth: passiveAuth });
    assert.deepEqual(Object.keys(models), ["claude-sonnet-4-6", "claude-fable-5"]);
    assert.deepEqual(models["claude-fable-5"].variants, { low: {}, high: {} });
    assert.equal(calls.filter(c => c.url.includes("/routing/model-definitions/")).length, 2);
    assert.equal(calls.filter(c => c.url.endsWith("/requests/api-call")).length, 0);
    assert.equal(await instance.auth.usage.fableExcluded(passiveAuth), false);
    const quota = await instance.auth.usage(() => passiveAuth);
    assert.equal(quota.windows.length, 2);
    assert.equal(calls.filter(c => c.url.endsWith("/requests/api-call")).length, 0);
  } finally {
    mockedFetch.mock.restore();
  }
});

test("switching between auto and passive-only never reuses cached readings or leaks upstream-only data", async () => {
  // 1) Auto -> passive-only on Claude Pro with profile, trial until, extra windows, Usage credits, resets, Not in plan.
  const h = harness({ files: t => [claudeRow("pro-1", "Pro", claudeSignals(t))] });
  const autoReading = await h.get();
  assert.equal(autoReading.plan, "Pro");
  assert.ok(autoReading.until);
  assert.equal(autoReading.resets.count, 1);
  assert.deepEqual(autoReading.windows.map(w => w.name), [
    "5 hours", "7 days", "7 days · Sonnet", "7 days · Fable", "Usage credits",
  ]);
  assert.equal(await h.usage.fableExcluded(h.auth()), true);
  const apiCallsAfterAuto = h.apiCalls().length;
  assert.equal(apiCallsAfterAuto, 2); // usage + profile

  // Switch immediately (same clock, well within 300s readTTL) to passive-only.
  const passiveReading = await h.get({ usageMode: "passive-only" });
  assert.equal(h.apiCalls().length, apiCallsAfterAuto, "switching to passive-only must send 0 api-call requests");
  assert.deepEqual(passiveReading.windows.map(w => [w.name, w.used]), [["5 hours", 35], ["7 days", 62]]);
  assert.equal(passiveReading.plan, undefined);
  assert.equal(passiveReading.until, undefined);
  assert.equal(passiveReading.resets, undefined);
  assert.equal(await h.usage.fableExcluded(h.auth({ usageMode: "passive-only" })), false);

  // 2) Auto -> passive-only on multi-credential Claude pool must not leak cached poolPlan from upstream memo.
  const pool = harness({ files: t => [
    claudeRow("p1", "One", claudeSignals(t)),
    claudeRow("p2", "Two"),
  ] });
  assert.equal((await pool.get()).plan, "Pro x 2");
  const poolApiAfterAuto = pool.apiCalls().length;
  const poolPassive = await pool.get({ usageMode: "passive-only" });
  assert.equal(pool.apiCalls().length, poolApiAfterAuto);
  assert.equal(poolPassive.plan, undefined);
  assert.equal(poolPassive.windows.length, 3);

  // 3) Auto -> passive-only on Codex must not leak cached reset credits.
  const cx = harness({ files: t => [codexRow("cx1", "Cx", codexSignals(t, "plus"))] });
  const cxAuto = await cx.get();
  assert.equal(cxAuto.resets.count, 1);
  const cxApiAfterAuto = cx.apiCalls().length;
  const cxPassive = await cx.get({ usageMode: "passive-only" });
  assert.equal(cx.apiCalls().length, cxApiAfterAuto);
  assert.equal(cxPassive.resets, undefined);
  assert.equal(cxPassive.plan, "plus");

  // 4) Reverse switch: passive-only (failed due to no signals) -> auto immediately performs active read.
  const rev = harness({ files: [claudeRow("pro-1", "Pro")] });
  const failedPassive = await rev.get({ usageMode: "passive-only" });
  assert.equal(typeof failedPassive.error, "string");
  assert.equal(rev.apiCalls().length, 0);
  const recoveredAuto = await rev.get();
  assert.equal(recoveredAuto.error, undefined);
  assert.equal(recoveredAuto.plan, "Pro");
  assert.equal(rev.apiCalls().length, 2);

  // 5) Reverse switch: passive-only (succeeded) -> auto within TTL still runs active read and shows full data.
  const revOk = harness({ files: t => [claudeRow("pro-1", "Pro", claudeSignals(t))] });
  const passiveFirst = await revOk.get({ usageMode: "passive-only" });
  assert.equal(passiveFirst.plan, undefined);
  assert.equal(revOk.apiCalls().length, 0);
  const autoSecond = await revOk.get({ usageMode: "auto" });
  assert.equal(autoSecond.plan, "Pro");
  assert.equal(autoSecond.resets.count, 1);
  assert.equal(revOk.apiCalls().length, 2);
  // Explicit "auto" and omitted usageMode share the same auto cache key and return identical readings.
  assert.deepEqual(await revOk.get(), autoSecond);
  assert.equal(revOk.apiCalls().length, 2);
});

test("passive-only keeps CPA management reads (modelRouting, rejection breaker) intact", async () => {
  const h = harness({
    files: [
      claudeRow("c1", "One", claudeSignals(start)),
      codexRow("x1", "Two", codexSignals(start)),
    ],
    credentialModels: { c1: ["claude-only", "shared"], x1: ["gpt-only", "shared"] },
  });
  const routed = await h.get({ usageMode: "passive-only", modelRouting: "enabled" });
  assert.equal(h.apiCalls().length, 0);
  assert.equal(h.calls.filter(c => c.url.includes("/credentials/models?")).length, 2);
  const claudeWin = routed.windows.find(w => w.name === "5 hours (Claude One)");
  const codexWin = routed.windows.find(w => w.name === "5 hours (Codex Two)");
  assert.deepEqual(claudeWin.models, ["claude-only"]);
  assert.deepEqual(codexWin.models, ["gpt-only"]);

  // Management 401 still trips the circuit breaker.
  const rejected = harness({ onRequest: () => new Response("denied", { status: 401 }) });
  const first = await rejected.get({ usageMode: "passive-only" });
  assert.match(first.error, /management access rejected/);
  rejected.advance(1_800_000);
  await rejected.get({ usageMode: "passive-only" });
  assert.equal(rejected.calls.length, 1);
});
