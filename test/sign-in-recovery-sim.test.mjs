import assert from "node:assert/strict";
import test from "node:test";
import { _internal } from "../index.ts";

const baseURL = "https://cpa.example.invalid";
const managementKey = "test-mgmt-key-sign-in-sim";
const claudeUsageURL = "https://api.anthropic.com/api/oauth/usage";
const claudeProfileURL = "https://api.anthropic.com/api/oauth/profile";
const codexUsageURL = "https://chatgpt.com/backend-api/wham/usage";
const codexCreditsURL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const start = Date.parse("2026-11-03T00:00:00Z");
const iso = ms => new Date(ms).toISOString();

function claudeUsageBody(at) {
  return {
    five_hour: { utilization: 25, resets_at: iso(at + 4 * HOUR) },
    seven_day: { utilization: 40, resets_at: iso(at + 5 * DAY) },
  };
}

function codexUsageBody(at) {
  return {
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: (at + 4 * HOUR) / 1000 },
      secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: (at + 5 * DAY) / 1000 },
    },
  };
}

async function runSimulation({
  durationMinutes,
  filesAt,
  usageResponseAt,
  selections = [""],
  selectionStartMinutes = {},
}) {
  let clock = start;
  const apiCalls = [];
  const credentialCalls = [];
  const resultsBySelection = Object.fromEntries(selections.map(sel => [sel, []]));

  const usage = _internal.createUsage({
    now: () => clock,
    request: async (url, init) => {
      if (url.endsWith("/credentials")) {
        credentialCalls.push(clock);
        return Response.json({ files: filesAt(clock) });
      }
      assert.ok(url.endsWith("/requests/api-call"));
      const body = JSON.parse(init.body);
      apiCalls.push({ at: clock, authIndex: body.auth_index, url: body.url });
      if (body.url === claudeProfileURL) {
        return Response.json({
          status_code: 200,
          body: JSON.stringify({
            organization: {
              organization_type: "claude_max",
              rate_limit_tier: "default_claude_max_5x",
              claude_code_trial_ends_at: null,
            },
          }),
        });
      }
      if (body.url === codexCreditsURL) {
        return Response.json({
          status_code: 200,
          body: JSON.stringify({
            available_count: 1,
            credits: [{
              id: "card-sim",
              status: "available",
              reset_type: "codex_rate_limits",
              expires_at: iso(start + 30 * DAY),
            }],
          }),
        });
      }
      const override = usageResponseAt(clock, body);
      if (override) return Response.json(override);
      if (body.url.startsWith(claudeUsageURL)) {
        return Response.json({ status_code: 200, body: JSON.stringify(claudeUsageBody(clock)) });
      }
      if (body.url === codexUsageURL) {
        return Response.json({ status_code: 200, body: JSON.stringify(codexUsageBody(clock)) });
      }
      throw new Error("unexpected api-call URL: " + body.url);
    },
  });

  for (let minute = 0; minute <= durationMinutes; minute++) {
    clock = start + minute * MINUTE;
    for (const sel of selections) {
      const firstMinute = selectionStartMinutes[sel] ?? 0;
      if (minute < firstMinute) continue;
      const result = await usage(() => ({
        type: "api",
        key: "test-biz-key-sim",
        metadata: { baseURL, managementKey, ...(sel ? { credential: sel } : {}) },
      }));
      resultsBySelection[sel].push({ at: clock, minute, result });
    }
  }

  return { apiCalls, credentialCalls, resultsBySelection };
}

function firstRecoveredAt(entries, afterAt) {
  const found = entries.find(entry =>
    entry.at >= afterAt && entry.result.error === undefined && Array.isArray(entry.result.windows) && entry.result.windows.length > 0);
  return found ? found.at : undefined;
}

test("sign-in recovery simulation (S1-S6): zero doomed calls, fast recovery, 429/legacy parity, aligned rechecks", async () => {
  const baselineMode = process.env.SIM_BASELINE === "1";

  // S1: Claude credential healthy -> CPA flags requires_sign_in: true with expired token for 3h -> re-signs in.
  const s1OutageStart = start + 5 * MINUTE;
  const s1SignInAt = s1OutageStart + 3 * HOUR + 10_000;
  const s1 = await runSimulation({
    durationMinutes: 260,
    filesAt: at => {
      if (at < s1OutageStart) {
        return [{
          provider: "claude",
          disabled: false,
          auth_index: "claude-s1",
          name: "claude-s1",
          label: "S1",
          success: 10,
          failed: 0,
          requires_sign_in: false,
          adopted_at: iso(start - HOUR),
          access_token_expires_at: iso(s1OutageStart),
        }];
      }
      if (at < s1SignInAt) {
        return [{
          provider: "claude",
          disabled: false,
          auth_index: "claude-s1",
          name: "claude-s1",
          label: "S1",
          success: 10,
          failed: 0,
          requires_sign_in: true,
          adopted_at: iso(start - HOUR),
          access_token_expires_at: iso(s1OutageStart),
        }];
      }
      return [{
        provider: "claude",
        disabled: false,
        auth_index: "claude-s1",
        name: "claude-s1",
        label: "S1",
        success: 10,
        failed: 0,
        requires_sign_in: false,
        adopted_at: iso(s1SignInAt),
        access_token_expires_at: iso(s1SignInAt + 8 * HOUR),
      }];
    },
    usageResponseAt: at => (at >= s1OutageStart && at < s1SignInAt
      ? { status_code: 401, body: JSON.stringify({ error: "token expired" }) }
      : undefined),
  });
  const s1OutageApiCalls = s1.apiCalls.filter(call =>
    call.authIndex === "claude-s1" && call.at >= s1OutageStart && call.at < s1SignInAt).length;
  const s1RecoveredAt = firstRecoveredAt(s1.resultsBySelection[""], s1SignInAt);
  const s1RecoveryMs = s1RecoveredAt !== undefined ? s1RecoveredAt - s1SignInAt : Infinity;

  // S2: Upstream returns 401 for 3h without CPA setting requires_sign_in -> re-signs in (adopted_at & access_token_expires_at change).
  const s2SignInAt = start + 3 * HOUR + 10_000;
  const s2 = await runSimulation({
    durationMinutes: 260,
    filesAt: at => [{
      provider: "claude",
      disabled: false,
      auth_index: "claude-s2",
      name: "claude-s2",
      label: "S2",
      success: 10,
      failed: 0,
      requires_sign_in: false,
      adopted_at: iso(at < s2SignInAt ? start - HOUR : s2SignInAt),
      access_token_expires_at: iso(at < s2SignInAt ? start + 8 * HOUR : s2SignInAt + 8 * HOUR),
    }],
    usageResponseAt: at => (at < s2SignInAt
      ? { status_code: 401, body: JSON.stringify({ error: "revoked" }) }
      : undefined),
  });
  const s2OutageApiCalls = s2.apiCalls.filter(call => call.authIndex === "claude-s2" && call.at < s2SignInAt).length;
  const s2RecoveredAt = firstRecoveredAt(s2.resultsBySelection[""], s2SignInAt);
  const s2RecoveryMs = s2RecoveredAt !== undefined ? s2RecoveredAt - s2SignInAt : Infinity;

  // S3: Upstream returns 429 for 2h then recovers; version fields change repeatedly during backoff.
  const s3RecoverAt = start + 2 * HOUR + 10_000;
  let s3Failures = 0;
  let s3ExpectedRetryAt = start;
  const s3Violations = [];
  const s3 = await runSimulation({
    durationMinutes: 200,
    filesAt: at => {
      const phase = Math.floor((at - start) / (20 * MINUTE));
      return [{
        provider: "claude",
        disabled: false,
        auth_index: "claude-s3",
        name: "claude-s3",
        label: "S3",
        success: 10,
        failed: 0,
        requires_sign_in: false,
        adopted_at: iso(start - HOUR + phase * MINUTE),
        access_token_expires_at: iso(start + 8 * HOUR + phase * MINUTE),
      }];
    },
    usageResponseAt: (at, body) => {
      if (!body.url.startsWith(claudeUsageURL)) return undefined;
      if (at < s3ExpectedRetryAt) {
        s3Violations.push({ at, expectedRetryAt: s3ExpectedRetryAt });
      }
      if (at < s3RecoverAt) {
        s3Failures++;
        const delay = Math.min(300_000 * 2 ** Math.min(s3Failures - 1, 4), 3_600_000);
        s3ExpectedRetryAt = at + delay;
        return { status_code: 429, body: JSON.stringify({ error: "rate limited" }) };
      }
      return undefined;
    },
  });
  const s3UsageCalls = s3.apiCalls.filter(call =>
    call.authIndex === "claude-s3" && call.url.startsWith(claudeUsageURL) && call.at <= start + 140 * MINUTE).length;
  const s3RecoveredAt = firstRecoveredAt(s3.resultsBySelection[""], s3RecoverAt);
  const s3RecoveryMs = s3RecoveredAt !== undefined ? s3RecoveredAt - s3RecoverAt : Infinity;

  // S4: Legacy CPA (none of the three fields), upstream 401 for 3h then recovers.
  const s4RecoverAt = start + 3 * HOUR + 10_000;
  const s4 = await runSimulation({
    durationMinutes: 260,
    filesAt: () => [{
      provider: "claude",
      disabled: false,
      auth_index: "claude-s4",
      name: "claude-s4",
      label: "S4",
    }],
    usageResponseAt: at => (at < s4RecoverAt
      ? { status_code: 401, body: JSON.stringify({ error: "unauthorized" }) }
      : undefined),
  });
  const s4OutageApiCalls = s4.apiCalls.filter(call => call.authIndex === "claude-s4" && call.at < s4RecoverAt).length;
  const s4TotalUsageCalls = s4.apiCalls.filter(call =>
    call.authIndex === "claude-s4" && call.url.startsWith(claudeUsageURL) && call.at <= start + 200 * MINUTE).length;
  const s4RecoveredAt = firstRecoveredAt(s4.resultsBySelection[""], s4RecoverAt);
  const s4RecoveryMs = s4RecoveredAt !== undefined ? s4RecoveredAt - s4RecoverAt : Infinity;

  // S5: Codex version of S1.
  const s5OutageStart = start + 5 * MINUTE;
  const s5SignInAt = s5OutageStart + 3 * HOUR + 10_000;
  const s5 = await runSimulation({
    durationMinutes: 260,
    filesAt: at => {
      const base = {
        provider: "codex",
        disabled: false,
        auth_index: "codex-s5",
        name: "codex-s5",
        label: "S5",
        id_token: { chatgpt_account_id: "fictional-workspace" },
        success: 10,
        failed: 0,
      };
      if (at < s5OutageStart) {
        return [{
          ...base,
          requires_sign_in: false,
          adopted_at: iso(start - HOUR),
          access_token_expires_at: iso(s5OutageStart),
        }];
      }
      if (at < s5SignInAt) {
        return [{
          ...base,
          requires_sign_in: true,
          adopted_at: iso(start - HOUR),
          access_token_expires_at: iso(s5OutageStart),
        }];
      }
      return [{
        ...base,
        requires_sign_in: false,
        adopted_at: iso(s5SignInAt),
        access_token_expires_at: iso(s5SignInAt + 8 * HOUR),
      }];
    },
    usageResponseAt: at => (at >= s5OutageStart && at < s5SignInAt
      ? { status_code: 401, body: JSON.stringify({ error: "token expired" }) }
      : undefined),
  });
  const s5OutageApiCalls = s5.apiCalls.filter(call =>
    call.authIndex === "codex-s5" && call.at >= s5OutageStart && call.at < s5SignInAt).length;
  const s5RecoveredAt = firstRecoveredAt(s5.resultsBySelection[""], s5SignInAt);
  const s5RecoveryMs = s5RecoveredAt !== undefined ? s5RecoveredAt - s5SignInAt : Infinity;

  // S6: Two selections ("" and "claude-s6") share one credential in 401 backoff.
  // Selection "" hits 401 at t=0 (retryAt=5m) and t=5m (retryAt=15m).
  // Selection "claude-s6" joins at t=9m (during 10m backoff) so baseline sets retryAt=14m then 19m (+4m late).
  // Upstream recovers at t=15m (the credential's backoff expiry).
  const s6BackoffExpiryAt = start + 15 * MINUTE;
  const s6 = await runSimulation({
    durationMinutes: 30,
    selections: ["", "claude-s6"],
    selectionStartMinutes: { "": 0, "claude-s6": 9 },
    filesAt: () => [{
      provider: "claude",
      disabled: false,
      auth_index: "claude-s6",
      name: "claude-s6",
      label: "S6",
    }],
    usageResponseAt: at => (at < s6BackoffExpiryAt
      ? { status_code: 401, body: JSON.stringify({ error: "unauthorized" }) }
      : undefined),
  });
  const s6DefaultRecheckAt = firstRecoveredAt(s6.resultsBySelection[""], s6BackoffExpiryAt);
  const s6ExplicitRecheckAt = firstRecoveredAt(s6.resultsBySelection["claude-s6"], s6BackoffExpiryAt);
  const s6DefaultLagMs = s6DefaultRecheckAt !== undefined ? s6DefaultRecheckAt - s6BackoffExpiryAt : Infinity;
  const s6ExplicitLagMs = s6ExplicitRecheckAt !== undefined ? s6ExplicitRecheckAt - s6BackoffExpiryAt : Infinity;
  const s6UsageCalls = s6.apiCalls.filter(call => call.url.startsWith(claudeUsageURL) && call.at <= start + 20 * MINUTE).length;

  if (process.env.SIM_DUMP === "1") {
    console.log("SIM_RESULT=" + JSON.stringify({
      S1: { outageApiCalls: s1OutageApiCalls, recoverySec: s1RecoveryMs / 1000 },
      S2: { outageApiCalls: s2OutageApiCalls, recoverySec: s2RecoveryMs / 1000 },
      S3: { usageCalls: s3UsageCalls, violations: s3Violations.length, recoverySec: s3RecoveryMs / 1000 },
      S4: { outageApiCalls: s4OutageApiCalls, totalUsageCalls: s4TotalUsageCalls, recoverySec: s4RecoveryMs / 1000 },
      S5: { outageApiCalls: s5OutageApiCalls, recoverySec: s5RecoveryMs / 1000 },
      S6: {
        usageCalls: s6UsageCalls,
        defaultLagSec: s6DefaultLagMs / 1000,
        explicitLagSec: s6ExplicitLagMs / 1000,
      },
    }));
  }

  if (baselineMode) return;

  // Acceptance thresholds from plan.
  assert.equal(s1OutageApiCalls, 0, `S1 outage api-calls=${s1OutageApiCalls} must be 0`);
  assert.ok(s1RecoveryMs <= 2 * MINUTE, `S1 recovery=${s1RecoveryMs}ms must be <= 2m`);

  assert.ok(s2RecoveryMs <= 6 * MINUTE, `S2 recovery=${s2RecoveryMs}ms must be <= 6m`);

  assert.equal(s3Violations.length, 0, `S3 had early upstream calls during 429 backoff: ${JSON.stringify(s3Violations)}`);
  assert.ok(s3UsageCalls <= 6, `S3 usage calls=${s3UsageCalls} must not exceed baseline 6`);
  assert.equal(s3RecoveredAt, start + 135 * MINUTE, "S3 version changes must not clear 429 backoff");

  assert.ok(Math.abs(s4OutageApiCalls - 6) <= 1, `S4 outage calls=${s4OutageApiCalls} must stay within +-1 of baseline 6`);
  assert.ok(s4RecoveryMs <= 15 * MINUTE, `S4 recovery=${s4RecoveryMs}ms must not be later than baseline`);

  assert.equal(s5OutageApiCalls, 0, `S5 outage api-calls=${s5OutageApiCalls} must be 0`);
  assert.ok(s5RecoveryMs <= 2 * MINUTE, `S5 recovery=${s5RecoveryMs}ms must be <= 2m`);

  assert.ok(s6DefaultLagMs >= 0 && s6DefaultLagMs <= MINUTE, `S6 default selection lag=${s6DefaultLagMs}ms must be <= 60s`);
  assert.ok(s6ExplicitLagMs >= 0 && s6ExplicitLagMs <= MINUTE, `S6 explicit selection lag=${s6ExplicitLagMs}ms must be <= 60s`);
});
