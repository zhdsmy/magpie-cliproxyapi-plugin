import assert from "node:assert/strict";
import test from "node:test";
import { _internal } from "../index.ts";
import { createMockCPA } from "./mock-cpa.mjs";
import { nextTurn } from "./sync.mjs";

const baseURL = "https://cpa.example.invalid";
const managementKey = "test-mgmt-key-sign-in-recovery";
const claudeUsageURL = "https://api.anthropic.com/api/oauth/usage";
const claudeProfileURL = "https://api.anthropic.com/api/oauth/profile";
const codexUsageURL = "https://chatgpt.com/backend-api/wham/usage";
const codexCreditsURL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const REJECTED_MESSAGE = "CPA upstream credential rejected; refresh it in CPA";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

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

const claudePayload = (at, used = 25) => ({
  five_hour: { utilization: used, resets_at: iso(at + 4 * HOUR) },
  seven_day: { utilization: 40, resets_at: iso(at + 5 * DAY) },
});

const codexPayload = (at, used = 20) => ({
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: used, limit_window_seconds: 18000, reset_at: (at + 4 * HOUR) / 1000 },
    secondary_window: { used_percent: 35, limit_window_seconds: 604800, reset_at: (at + 5 * DAY) / 1000 },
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
  files = () => [claudeRow()],
  claudeUsage = at => envelope(claudePayload(at)),
  profile = () => envelope({}, 404),
  codexUsage = at => envelope(codexPayload(at)),
  codexCredits = () => envelope({}, 404),
  onRequest,
} = {}) {
  let clock = start;
  const h = {
    files,
    claudeUsage,
    profile,
    codexUsage,
    codexCredits,
    requests: [],
    apiCalls: [],
    credCalls: [],
    now: () => clock,
    advance: ms => { clock += ms; },
  };
  h.usage = _internal.createUsage({
    now: () => clock,
    request: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      h.requests.push({ at: clock, url, body });
      if (onRequest) {
        const override = await onRequest(url, init, h);
        if (override) return override;
      }
      if (url.endsWith("/credentials")) {
        h.credCalls.push(clock);
        const list = typeof h.files === "function" ? h.files(clock) : h.files;
        return Response.json({ files: list });
      }
      assert.ok(url.endsWith("/requests/api-call"));
      h.apiCalls.push({ at: clock, ...body });
      if (body.url === claudeProfileURL) {
        return Response.json(typeof h.profile === "function" ? h.profile(clock, body) : h.profile);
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
  h.get = (extra = {}) => h.usage(() => ({
    type: "api",
    key: "test-biz-key",
    metadata: { baseURL, managementKey, ...extra },
  }));
  h.usageCalls = (authIndex) => h.apiCalls.filter(call =>
    call.url !== claudeProfileURL &&
    call.url !== codexCreditsURL &&
    (authIndex === undefined || call.auth_index === authIndex));
  return h;
}

test("R1: requires_sign_in true with expired/missing/unparseable token stops api-call for Claude and Codex", async () => {
  const expiredValues = [
    undefined,
    null,
    "",
    "not-a-date",
    12345,
    iso(start - 1),
    iso(start), // equal to now: not later than current time
  ];
  for (const provider of ["claude", "codex"]) {
    for (const access_token_expires_at of expiredValues) {
      const row = provider === "claude"
        ? claudeRow("c1", { requires_sign_in: true, access_token_expires_at })
        : codexRow("x1", { requires_sign_in: true, access_token_expires_at });
      const h = createHarness({ files: [row] });
      const result = await h.get();
      assert.equal(h.apiCalls.length, 0, `${provider} ${String(access_token_expires_at)} must make 0 api-calls`);
      assert.deepEqual(result, { error: REJECTED_MESSAGE, signIn: "kept" });
    }
  }
});

test("R1: requires_sign_in true with valid future token or non-boolean requires_sign_in behaves like baseline", async () => {
  // Valid token (even 1ms in the future) still reads upstream normally.
  for (const provider of ["claude", "codex"]) {
    const h = createHarness({
      files: () => [provider === "claude"
        ? claudeRow("c1", { requires_sign_in: true, access_token_expires_at: iso(start + 10 * MINUTE) })
        : codexRow("x1", { requires_sign_in: true, access_token_expires_at: iso(start + 10 * MINUTE) })],
    });
    const first = await h.get();
    assert.equal(first.error, undefined);
    assert.equal(first.signIn, "kept");
    assert.ok(first.windows.length === 2);
    assert.ok(h.usageCalls().length >= 1);

    // Once token expires and card cache expires, R1 blocks without sending another api-call.
    const callsBeforeExpiry = h.apiCalls.length;
    h.advance(10 * MINUTE);
    const stale = await h.get();
    assert.equal(h.apiCalls.length, callsBeforeExpiry, "expired requires_sign_in must not call api-call");
    assert.deepEqual(stale, first, "within 15m stale window still shows last good reading");
    h.advance(6 * MINUTE); // 16m since updatedAt -> beyond STALE_MAX_AGE_MS
    const errored = await h.get();
    assert.equal(h.apiCalls.length, callsBeforeExpiry);
    assert.deepEqual(errored, { error: REJECTED_MESSAGE, signIn: "kept" });
  }

  // Non-boolean requires_sign_in values are ignored even if access_token_expires_at is expired.
  for (const requires_sign_in of ["true", 1, {}, [], null, undefined, false]) {
    const h = createHarness({
      files: [claudeRow("c1", { requires_sign_in, access_token_expires_at: iso(start - HOUR) })],
    });
    const result = await h.get();
    assert.equal(result.error, undefined, `requires_sign_in=${JSON.stringify(requires_sign_in)} must not trigger R1`);
    assert.equal(h.usageCalls().length, 1);
  }
});

test("R1: does not accumulate backoff over 2h outage and recovers on first 60s recheck after re-sign-in", async () => {
  let signedOut = true;
  const h = createHarness({
    files: () => [claudeRow("c1", {
      success: 10,
      failed: 0,
      requires_sign_in: signedOut,
      adopted_at: iso(signedOut ? start - HOUR : start + 2 * HOUR),
      access_token_expires_at: iso(signedOut ? start - MINUTE : start + 10 * HOUR),
    })],
  });

  // Poll every 60s for 2 hours while blocked by R1 -> 0 api-calls, credentials polled every 60s.
  for (let m = 0; m < 120; m++) {
    const res = await h.get();
    assert.deepEqual(res, { error: REJECTED_MESSAGE, signIn: "kept" });
    h.advance(MINUTE);
  }
  assert.equal(h.apiCalls.length, 0);
  assert.equal(h.credCalls.length, 120);

  // Re-sign in at 2h -> the very next check immediately calls upstream and recovers.
  signedOut = false;
  const recovered = await h.get();
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.windows[0].used, 25);
  assert.equal(h.usageCalls().length, 1);
});

test("R1: preserves existing 401/429 backoff state; re-sign-in clears prior 401 via R2 but keeps prior 429", async () => {
  // 1) Prior 429 backoff (Retry-After 30m) is preserved across an R1 interval and still respected after re-sign-in.
  let signedOut = false;
  let versionNum = 1;
  const h429 = createHarness({
    files: () => [claudeRow("c1", {
      requires_sign_in: signedOut,
      adopted_at: iso(start - HOUR + versionNum * MINUTE),
      access_token_expires_at: iso(signedOut ? start - MINUTE : start + 8 * HOUR),
    })],
    claudeUsage: () => envelope({}, 429, { "Retry-After": ["1800"] }),
  });
  await h429.get(); // t=0: 429 -> state.retryAt = 30m
  assert.equal(h429.usageCalls().length, 1);

  h429.advance(5 * MINUTE); // t=5m: R1 kicks in, must not touch state.retryAt or state.error
  signedOut = true;
  assert.deepEqual(await h429.get(), { error: REJECTED_MESSAGE, signIn: "kept" });
  assert.equal(h429.usageCalls().length, 1);

  h429.advance(MINUTE); // t=6m: user re-signs in with new version while still inside 30m 429 backoff
  signedOut = false;
  versionNum = 2;
  const still429 = await h429.get();
  assert.match(still429.error, /rate-limited/);
  assert.equal(h429.usageCalls().length, 1, "R1 + re-sign-in must not erase prior 429 backoff");

  // 2) Prior 401 backoff (failures=2 -> 10m) is NOT incremented by R1, and re-sign-in clears it immediately via R2.
  let s401SignedOut = false;
  let s401Version = 1;
  let s401Status = 401;
  const h401 = createHarness({
    files: () => [claudeRow("c1", {
      requires_sign_in: s401SignedOut,
      adopted_at: iso(start - HOUR + s401Version * MINUTE),
      access_token_expires_at: iso(s401SignedOut ? start - MINUTE : start + 8 * HOUR),
    })],
    claudeUsage: at => s401Status === 200 ? envelope(claudePayload(at, 14)) : envelope({}, s401Status),
  });
  await h401.get(); // t=0: 401 (failures=1, retryAt=5m)
  h401.advance(5 * MINUTE);
  await h401.get(); // t=5m: 401 (failures=2, retryAt=15m)
  assert.equal(h401.usageCalls().length, 2);

  h401.advance(5 * MINUTE); // t=10m: R1 kicks in during 10m backoff -> 0 api-calls, schedules 60s recheck
  s401SignedOut = true;
  assert.deepEqual(await h401.get(), { error: REJECTED_MESSAGE, signIn: "kept" });
  assert.equal(h401.usageCalls().length, 2);

  h401.advance(MINUTE); // t=11m (still < state.retryAt 15m): user re-signs in -> R2 clears 401 immediately!
  s401SignedOut = false;
  s401Version = 2;
  s401Status = 200;
  const recovered401 = await h401.get();
  assert.equal(recovered401.error, undefined);
  assert.equal(recovered401.windows[0].used, 14);
  assert.equal(h401.usageCalls().length, 3);
});

test("R2: version change clears 401 backoff immediately for Claude and Codex; unchanged version respects backoff", async () => {
  for (const provider of ["claude", "codex"]) {
    const variants = [
      { field: "adopted_at", before: { adopted_at: iso(start - HOUR) }, after: { adopted_at: iso(start + MINUTE) } },
      {
        field: "access_token_expires_at",
        before: { access_token_expires_at: iso(start + HOUR) },
        after: { access_token_expires_at: iso(start + 8 * HOUR) },
      },
      {
        field: "requires_sign_in",
        before: { requires_sign_in: true, access_token_expires_at: iso(start + HOUR) },
        after: { requires_sign_in: false, access_token_expires_at: iso(start + HOUR) },
      },
    ];
    for (const { field, before, after } of variants) {
      let current = before;
      let status = 401;
      const h = createHarness({
        files: () => [provider === "claude" ? claudeRow("cred-1", current) : codexRow("cred-1", current)],
        claudeUsage: at => status === 200 ? envelope(claudePayload(at, 12)) : envelope({}, status),
        codexUsage: at => status === 200 ? envelope(codexPayload(at, 12)) : envelope({}, status),
      });

      // Two 401s put the credential into a 10m backoff (retryAt = t + 10m).
      assert.equal((await h.get()).error, REJECTED_MESSAGE);
      h.advance(5 * MINUTE);
      assert.equal((await h.get()).error, REJECTED_MESSAGE);
      assert.equal(h.usageCalls().length, 2);

      // 5m into the 10m backoff with version unchanged -> still in backoff, 0 new api-calls.
      h.advance(5 * MINUTE);
      assert.equal((await h.get()).error, REJECTED_MESSAGE);
      assert.equal(h.usageCalls().length, 2, `${provider} unchanged ${field} must stay in backoff`);

      // Version changes while still in 10m backoff (at +1m via another selection, or after 5m? Use another selection to probe immediately inside backoff).
      current = after;
      status = 200;
      h.advance(MINUTE);
      const recovered = await h.get({ credential: "cred-1" });
      assert.equal(recovered.error, undefined, `${provider} ${field} change must clear 401 backoff`);
      assert.equal(recovered.windows[0].used, 12);
      assert.equal(h.usageCalls().length, 3);
    }
  }
});

test("R2: missing version fields or changes to non-version fields never clear 401 backoff", async () => {
  // 1) All three version fields missing (or wrong types) -> unknown version, baseline behavior.
  for (const fields of [
    {},
    { requires_sign_in: "false", adopted_at: 123, access_token_expires_at: null },
  ]) {
    let extra = fields;
    const h = createHarness({
      files: () => [claudeRow("c1", extra)],
      claudeUsage: () => envelope({}, 401),
    });
    await h.get();
    h.advance(5 * MINUTE);
    await h.get(); // failures = 2, retryAt = +10m
    assert.equal(h.usageCalls().length, 2);

    // Even if valid fields appear later, failure version was unknown -> must NOT clear backoff.
    extra = { requires_sign_in: false, adopted_at: iso(start + 6 * MINUTE), access_token_expires_at: iso(start + 8 * HOUR) };
    h.advance(MINUTE);
    await h.get({ credential: "c1" });
    assert.equal(h.usageCalls().length, 2, "unknown failure version must not clear backoff");
  }

  // 2) Failure had known version, then fields disappear -> current version unknown -> must NOT clear backoff.
  let present = true;
  const hDisappear = createHarness({
    files: () => [claudeRow("c1", present
      ? { requires_sign_in: false, adopted_at: iso(start - HOUR), access_token_expires_at: iso(start + 8 * HOUR) }
      : {})],
    claudeUsage: () => envelope({}, 401),
  });
  await hDisappear.get();
  hDisappear.advance(5 * MINUTE);
  await hDisappear.get(); // failures = 2, retryAt = +10m
  present = false;
  hDisappear.advance(MINUTE);
  await hDisappear.get({ credential: "c1" });
  assert.equal(hDisappear.usageCalls().length, 2, "unknown current version must not clear backoff");

  // 3) Changes to modtime, updated_at, last_refresh, success, failed, status, recent_requests, quota -> must NOT clear 401 backoff.
  let tick = 0;
  const hNoise = createHarness({
    files: () => [claudeRow("c1", {
      requires_sign_in: false,
      adopted_at: iso(start - HOUR),
      access_token_expires_at: iso(start + 8 * HOUR),
      modtime: iso(start + tick * MINUTE),
      updated_at: iso(start + tick * MINUTE),
      last_refresh: iso(start + tick * MINUTE),
      success: tick,
      failed: tick * 2,
      status: tick % 2 === 0 ? "active" : "error",
      recent_requests: [{ time: "00:00-00:10", success: tick, failed: 0 }],
      quota: { observed_at: iso(start - HOUR), signals: { tick: String(tick) } },
    })],
    claudeUsage: () => envelope({}, 401),
  });
  await hNoise.get();
  hNoise.advance(5 * MINUTE);
  await hNoise.get(); // failures = 2, retryAt = +10m
  tick++;
  hNoise.advance(MINUTE);
  await hNoise.get({ credential: "c1" });
  assert.equal(hNoise.usageCalls().length, 2, "non-version field changes must not clear 401 backoff");
});

test("R2: forced read after 401 clear performs a real upstream read even when traffic count is unchanged and within idleTtl", async () => {
  let traffic = { success: 0, failed: 0 };
  let versionFields = {
    requires_sign_in: false,
    adopted_at: iso(start - HOUR),
    access_token_expires_at: iso(start + 8 * HOUR),
  };
  let response = at => envelope(claudePayload(at, 25));

  const h = createHarness({
    files: () => [claudeRow("c1", { ...traffic, ...versionFields })],
    claudeUsage: at => response(at),
  });

  // t=0: initial good read (used=25, readTrafficCount=0, readAt=0).
  const first = await h.get();
  assert.equal(first.windows[0].used, 25);
  assert.equal(h.usageCalls().length, 1);

  // t=5m: traffic changed -> triggers active read -> fails with 401 (retryAt=10m, readTrafficCount still 0).
  h.advance(5 * MINUTE);
  traffic = { success: 1, failed: 0 };
  response = () => envelope({}, 401);
  await h.get();
  assert.equal(h.usageCalls().length, 2);

  // t=6m: traffic matches readTrafficCount (0 === 0, e.g. CPA restart) AND age=6m < idleTtl (27-30m),
  // AND version changes -> R2 MUST bypass idle reuse and perform a real upstream read (returning used=9).
  h.advance(MINUTE);
  traffic = { success: 0, failed: 0 };
  versionFields = {
    requires_sign_in: false,
    adopted_at: iso(start + 6 * MINUTE),
    access_token_expires_at: iso(start + 14 * HOUR),
  };
  response = at => envelope(claudePayload(at, 9));
  const recovered = await h.get({ credential: "c1" });
  assert.equal(h.usageCalls().length, 3, "R2 clear must perform a real upstream read, not idle reuse");
  assert.equal(recovered.windows[0].used, 9);
});

test("R2: another 401 after clear restarts backoff at failures=1 (300s) and same version triggers at most once", async () => {
  let versionNum = 1;
  const h = createHarness({
    files: () => [claudeRow("c1", {
      requires_sign_in: false,
      adopted_at: iso(start - HOUR + versionNum * MINUTE),
      access_token_expires_at: iso(start + 8 * HOUR),
    })],
    claudeUsage: () => envelope({}, 401),
  });

  // Fail twice with v1 -> failures=2, retryAt = t + 10m.
  await h.get();
  h.advance(5 * MINUTE);
  await h.get();
  assert.equal(h.usageCalls().length, 2);

  // Change to v2 at +1m -> clears 401 backoff -> reads upstream -> 401 again!
  // Failures must restart at 1 (300s backoff, NOT 20m).
  versionNum = 2;
  h.advance(MINUTE); // t = 6m
  await h.get({ credential: "c1" });
  assert.equal(h.usageCalls().length, 3);

  // Same v2 at t = 7m (another selection) -> MUST NOT trigger a second early read!
  h.advance(MINUTE); // t = 7m
  await h.get({ credential: "c1-wait", managementURL: undefined }); // wrong selection doesn't matter; check same cred via blank selection at t=10m
  h.advance(3 * MINUTE); // t = 10m (4m after t=6m failure < 5m backoff)
  await h.get(); // entry("") had retryAt=10m (5m after t=5m failure) -> hits credentialReading at t=10m < state.retryAt (11m)
  assert.equal(h.usageCalls().length, 3, "same version v2 must trigger early read at most once");

  // At t = 11m (exactly 300s after t=6m failure -> proves failures restarted from 1, not 3=20m): retries upstream!
  h.advance(MINUTE); // t = 11m
  await h.get();
  assert.equal(h.usageCalls().length, 4, "backoff after R2 re-401 must restart from failures=1 (300s)");
});

test("R2: 429, 5xx, network error, timeout and management error never clear backoff on version change", async () => {
  const cases = [
    { name: "429", handler: () => Response.json(envelope({}, 429)) },
    { name: "500", handler: () => Response.json(envelope({}, 500)) },
    { name: "503", handler: () => Response.json(envelope({}, 503)) },
    { name: "network", handler: () => { throw new Error("socket hang up"); } },
    { name: "mgmt-503", handler: () => new Response("unavailable", { status: 503 }) },
  ];

  for (const { name, handler } of cases) {
    let versionNum = 1;
    let apiCount = 0;
    const h = createHarness({
      files: () => [claudeRow("c1", {
        requires_sign_in: false,
        adopted_at: iso(start - HOUR + versionNum * MINUTE),
        access_token_expires_at: iso(start + 8 * HOUR + versionNum * MINUTE),
      })],
      onRequest: url => {
        if (!url.endsWith("/requests/api-call")) return undefined;
        apiCount++;
        return handler();
      },
    });

    await h.get();
    h.advance(5 * MINUTE);
    await h.get(); // failures = 2, retryAt = t + 10m
    assert.equal(apiCount, 2, `${name}: expected 2 failures`);

    versionNum = 2;
    h.advance(MINUTE);
    await h.get({ credential: "c1" });
    assert.equal(apiCount, 2, `${name}: version change must NOT clear backoff`);
  }

  // Timeout during api-call also must NOT clear backoff on version change.
  let versionNum = 1;
  let apiCount = 0;
  let clock = start;
  const controllers = [];
  const timeoutUsage = _internal.createUsage({
    now: () => clock,
    timeout: () => {
      const c = new AbortController();
      controllers.push(c);
      return c.signal;
    },
    request: async url => {
      if (url.endsWith("/credentials")) {
        return Response.json({
          files: [claudeRow("c1", {
            requires_sign_in: false,
            adopted_at: iso(start - HOUR + versionNum * MINUTE),
            access_token_expires_at: iso(start + 8 * HOUR + versionNum * MINUTE),
          })],
        });
      }
      apiCount++;
      controllers.at(-1).abort(new DOMException("timed out", "TimeoutError"));
      return new Promise(() => {});
    },
  });
  const getTimeout = (credential) => timeoutUsage(() => ({
    type: "api",
    key: "test-biz-key",
    metadata: { baseURL, managementKey, ...(credential ? { credential } : {}) },
  }));
  await getTimeout();
  await nextTurn();
  clock += 5 * MINUTE;
  await getTimeout(); // failures=2, retryAt=+10m
  await nextTurn();
  assert.equal(apiCount, 2);
  versionNum = 2;
  clock += MINUTE;
  await getTimeout("c1");
  assert.equal(apiCount, 2, "timeout: version change must NOT clear backoff");
});

test("R3: upstream backoff aligns entry.retryAt; non-upstream failures stay at 300s", async () => {
  // 1) 429 with non-5m-aligned Retry-After (420s = 7m): entry rechecks at 5m, aligns retryAt to 7m (not 10m).
  let status = 429;
  const h429 = createHarness({
    claudeUsage: at => status === 200
      ? envelope(claudePayload(at, 11))
      : envelope({}, 429, { "Retry-After": ["420"] }),
  });
  await h429.get(); // t=0: state.retryAt=7m, entry.retryAt=5m
  assert.equal(h429.usageCalls().length, 1);

  h429.advance(5 * MINUTE); // t=5m: rechecks /credentials, sees state.retryAt=7m -> aligns entry.retryAt=7m
  status = 200;
  await h429.get();
  assert.equal(h429.usageCalls().length, 1);

  h429.advance(2 * MINUTE - 1); // t=6m59.999s: still cached error
  await h429.get();
  assert.equal(h429.usageCalls().length, 1);

  h429.advance(1); // t=7m00.000s: wakes up right at state.retryAt and recovers!
  const ok = await h429.get();
  assert.equal(ok.error, undefined);
  assert.equal(ok.windows[0].used, 11);
  assert.equal(h429.usageCalls().length, 2);

  // 2) Two selections sharing a credential in 401 backoff: second selection aligns to state.retryAt.
  let s401 = 401;
  const hShared = createHarness({
    claudeUsage: at => s401 === 200 ? envelope(claudePayload(at, 19)) : envelope({}, 401),
  });
  await hShared.get(); // t=0: state.retryAt=5m
  hShared.advance(4 * MINUTE); // t=4m: explicit selection hits backoff -> aligns entry.retryAt to 5m (not 9m)
  assert.equal((await hShared.get({ credential: "claude-one" })).error, REJECTED_MESSAGE);
  hShared.advance(MINUTE); // t=5m
  s401 = 200;
  const explicitOk = await hShared.get({ credential: "claude-one" });
  assert.equal(explicitOk.error, undefined);
  assert.equal(explicitOk.windows[0].used, 19);

  // 3) Non-upstream failures (/credentials 503, missing selection) keep fixed 300s backoff.
  const hMgmt = createHarness({
    onRequest: url => url.endsWith("/credentials") ? new Response("down", { status: 503 }) : undefined,
  });
  await hMgmt.get();
  hMgmt.advance(5 * MINUTE - 1);
  await hMgmt.get();
  assert.equal(hMgmt.requests.length, 1, "management 503 must keep 300s backoff");
  hMgmt.advance(1);
  await hMgmt.get();
  assert.equal(hMgmt.requests.length, 2);

  const hMissing = createHarness({ files: [] });
  await hMissing.get();
  hMissing.advance(5 * MINUTE - 1);
  await hMissing.get();
  assert.equal(hMissing.credCalls.length, 1, "missing credential must keep 300s backoff");
  hMissing.advance(1);
  await hMissing.get();
  assert.equal(hMissing.credCalls.length, 2);

  // 4) Management 401/403 circuit breaker stays permanently blocked even when a sibling hit R1.
  let mgmtCalls = 0;
  const hBreaker = createHarness({
    files: () => [
      claudeRow("r1-cred", { requires_sign_in: true, access_token_expires_at: iso(start - MINUTE) }),
      claudeRow("other-cred"),
    ],
    onRequest: url => {
      mgmtCalls++;
      if (url.endsWith("/requests/api-call")) return new Response("forbidden", { status: 403 });
      return undefined;
    },
  });
  const blockedRes = await hBreaker.get();
  assert.match(blockedRes.error, /management access rejected/);
  assert.equal(mgmtCalls, 2);
  hBreaker.advance(MINUTE);
  await hBreaker.get();
  hBreaker.advance(10 * MINUTE);
  await hBreaker.get();
  assert.equal(mgmtCalls, 2, "management 403 must remain blocked despite R1 sibling");
});

test("R3: multi-credential pool with one R1 credential rechecks every 60s without extra upstream calls on healthy sibling", async () => {
  // Test both idle-counter-equipped sibling and legacy (no counters) sibling.
  for (const withCounters of [true, false]) {
    let secondSignedOut = true;
    const h = createHarness({
      files: () => [
        claudeRow("healthy-1", {
          label: "Healthy",
          ...(withCounters ? { success: 5, failed: 0 } : {}),
          requires_sign_in: false,
          adopted_at: iso(start - HOUR),
          access_token_expires_at: iso(start + 8 * HOUR),
        }),
        claudeRow("expired-2", {
          label: "Expired",
          ...(withCounters ? { success: 5, failed: 0 } : {}),
          requires_sign_in: secondSignedOut,
          adopted_at: iso(secondSignedOut ? start - HOUR : start + 7 * MINUTE),
          access_token_expires_at: iso(secondSignedOut ? start - MINUTE : start + 8 * HOUR),
        }),
      ],
    });

    // t=0..6m: poll every 60s. Card succeeds with Healthy windows + Expired aside row.
    for (let m = 0; m < 7; m++) {
      const res = await h.get();
      assert.equal(res.error, undefined);
      assert.equal(res.signIn, "kept");
      assert.equal(res.windows.length, 3);
      assert.deepEqual(res.windows[0], {
        name: "Claude Expired",
        display: "Quota unavailable; check credential in CPA",
        aside: true,
      });
      assert.equal(h.usageCalls("expired-2").length, 0);
      h.advance(MINUTE);
    }

    // With counters: healthy-1 called upstream only ONCE (t=0, then 5m cache + idle reuse).
    // Without counters: healthy-1 called upstream only TWICE (t=0 and t=5m, never at 1/2/3/4/6m).
    assert.equal(h.usageCalls("healthy-1").length, withCounters ? 1 : 2);
    assert.equal(h.credCalls.length, 7, "card must recheck /credentials every 60s while sibling is R1-blocked");

    // t=7m: expired-2 re-signs in -> recovers on the very next 60s check; healthy-1 makes 0 extra calls.
    secondSignedOut = false;
    const recovered = await h.get();
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.windows.length, 4);
    assert.equal(h.usageCalls("expired-2").length, 1);
    assert.equal(h.usageCalls("healthy-1").length, withCounters ? 1 : 2);
  }
});

test("Passive-only mode is completely unaffected by requires_sign_in, adopted_at and access_token_expires_at", async () => {
  for (const provider of ["claude", "codex"]) {
    const signals = provider === "claude" ? claudeSignals(start) : codexSignals(start);
    const makeRow = extra => provider === "claude"
      ? claudeRow("p1", { quota: signals, ...extra })
      : codexRow("p1", { quota: signals, ...extra });

    const hPlain = createHarness({ files: () => [makeRow({})] });
    const hFields = createHarness({
      files: () => [makeRow({
        requires_sign_in: true,
        adopted_at: iso(start - HOUR),
        access_token_expires_at: iso(start - MINUTE),
      })],
    });

    const rPlain = await hPlain.get({ usageMode: "passive-only" });
    const rFields = await hFields.get({ usageMode: "passive-only" });
    assert.deepEqual(rFields, rPlain);
    assert.equal(hFields.apiCalls.length, 0);
    assert.equal(hPlain.apiCalls.length, 0);

    // Without passive signals: still errors with passive-only message and 300s retry (not 60s).
    const hNoSigPlain = createHarness({ files: [provider === "claude" ? claudeRow("p1") : codexRow("p1")] });
    const hNoSigFields = createHarness({
      files: [provider === "claude"
        ? claudeRow("p1", { requires_sign_in: true, access_token_expires_at: iso(start - MINUTE) })
        : codexRow("p1", { requires_sign_in: true, access_token_expires_at: iso(start - MINUTE) })],
    });
    const ePlain = await hNoSigPlain.get({ usageMode: "passive-only" });
    const eFields = await hNoSigFields.get({ usageMode: "passive-only" });
    assert.deepEqual(eFields, ePlain);
    hNoSigFields.advance(MINUTE);
    await hNoSigFields.get({ usageMode: "passive-only" });
    assert.equal(hNoSigFields.credCalls.length, 1, "passive-only must not shorten retry to 60s");
    hNoSigFields.advance(4 * MINUTE);
    await hNoSigFields.get({ usageMode: "passive-only" });
    assert.equal(hNoSigFields.credCalls.length, 2);
  }
});

test("mock CPA end-to-end: R1 skips api-call, re-sign-in recovers in 60s with real HTTP transport", async t => {
  const baseNow = Date.now();
  const mock = await createMockCPA(0, {
    files: [{
      provider: "claude",
      disabled: false,
      auth_index: "index-one",
      name: "one",
      label: "First",
      requires_sign_in: true,
      adopted_at: new Date(baseNow - HOUR).toISOString(),
      access_token_expires_at: new Date(baseNow - MINUTE).toISOString(),
    }],
  });
  t.after(async () => {
    mock.server.closeAllConnections();
    await new Promise(resolve => mock.server.close(resolve));
  });

  let clock = baseNow;
  const usage = _internal.createUsage({ now: () => clock });
  const getAuth = () => ({
    type: "api",
    key: "test-biz-key-sandbox",
    metadata: { baseURL: mock.origin, managementKey: "test-mgmt-key-LEAKCHECK" },
  });

  const blocked = await usage(getAuth);
  assert.deepEqual(blocked, { error: REJECTED_MESSAGE, signIn: "kept" });
  assert.equal(
    mock.state.requests.filter(req => req.path === "/v8/management/requests/api-call").length,
    0,
  );

  // Re-sign in via mock /__mode and advance 60s.
  await fetch(mock.origin + "/__mode", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      files: [{
        provider: "claude",
        disabled: false,
        auth_index: "index-one",
        name: "one",
        label: "First",
        requires_sign_in: false,
        adopted_at: new Date(baseNow + MINUTE).toISOString(),
        access_token_expires_at: new Date(baseNow + 8 * HOUR).toISOString(),
      }],
    }),
  });
  clock += MINUTE;
  const ok = await usage(getAuth);
  assert.equal(ok.error, undefined);
  assert.equal(ok.signIn, "kept");
  assert.equal(ok.windows[0].used, 25);
  assert.ok(
    mock.state.requests.filter(req => req.path === "/v8/management/requests/api-call").length >= 1,
  );
});
