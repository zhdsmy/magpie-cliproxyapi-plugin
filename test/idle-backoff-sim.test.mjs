import assert from "node:assert/strict";
import test from "node:test";
import { _internal } from "../index.ts";

const baseURL = "https://cpa.example.invalid";
const managementKey = "test-mgmt-key-sim";
const claudeUsageURL = "https://api.anthropic.com/api/oauth/usage";
const claudeProfileURL = "https://api.anthropic.com/api/oauth/profile";
const codexUsageURL = "https://chatgpt.com/backend-api/wham/usage";
const codexCreditsURL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const MINUTES_PER_DAY = 1440;

const start = Date.parse("2026-11-03T00:00:00Z");
const iso = ms => new Date(ms).toISOString();
const nextFiveHourReset = at => start + (Math.floor((at - start) / (5 * HOUR)) + 1) * 5 * HOUR;
const weekReset = start + 7 * DAY;
const grantExpiry = start + 30 * DAY;

const claudeSignalsAt = at => ({
  observed_at: iso(at),
  signals: {
    "Anthropic-Ratelimit-Unified-5h-Utilization": "0.30",
    "Anthropic-Ratelimit-Unified-5h-Reset": String(nextFiveHourReset(at) / 1000),
    "Anthropic-Ratelimit-Unified-7d-Utilization": "0.45",
    "Anthropic-Ratelimit-Unified-7d-Reset": String(weekReset / 1000),
  },
});

const codexSignalsAt = at => ({
  observed_at: iso(at),
  signals: {
    "x-codex-primary-used-percent": "30",
    "x-codex-primary-window-minutes": "300",
    "x-codex-primary-reset-at": String(nextFiveHourReset(at) / 1000),
    "x-codex-secondary-used-percent": "45",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": String(weekReset / 1000),
    "x-codex-plan-type": "plus",
  },
});

async function simulateDay(filesAt) {
  let clock = start;
  const byCredentialAndUrl = new Map();
  const timestampsByCredential = new Map();

  const record = (authIndex, url, at) => {
    const credMap = byCredentialAndUrl.get(authIndex) ?? new Map();
    credMap.set(url, (credMap.get(url) ?? 0) + 1);
    byCredentialAndUrl.set(authIndex, credMap);
    if (url !== claudeProfileURL) {
      const times = timestampsByCredential.get(authIndex) ?? [];
      times.push(at);
      timestampsByCredential.set(authIndex, times);
    }
  };

  const usage = _internal.createUsage({
    now: () => clock,
    request: async (url, init) => {
      if (url.endsWith("/credentials")) {
        const minute = Math.floor((clock - start) / MINUTE);
        return Response.json({ files: filesAt(clock, minute) });
      }
      assert.ok(url.endsWith("/requests/api-call"));
      const body = JSON.parse(init.body);
      record(body.auth_index, body.url, clock);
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
      if (body.url.startsWith(claudeUsageURL)) {
        return Response.json({
          status_code: 200,
          body: JSON.stringify({
            five_hour: { utilization: 30, resets_at: iso(nextFiveHourReset(clock)) },
            seven_day: { utilization: 45, resets_at: iso(weekReset) },
            cedar_ember: {
              eligible: true,
              grants: [{
                id: "grant-sim",
                resets_total: 1,
                resets_left: 1,
                type: "weekly",
                starts_at: iso(start - DAY),
                ends_at: iso(grantExpiry),
              }],
            },
          }),
        });
      }
      if (body.url === codexUsageURL) {
        return Response.json({
          status_code: 200,
          body: JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: {
                used_percent: 30,
                limit_window_seconds: 18000,
                reset_at: nextFiveHourReset(clock) / 1000,
              },
              secondary_window: {
                used_percent: 45,
                limit_window_seconds: 604800,
                reset_at: weekReset / 1000,
              },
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
              expires_at: iso(grantExpiry),
            }],
          }),
        });
      }
      throw new Error("unexpected api-call URL: " + body.url);
    },
  });

  const getAuth = () => ({ type: "api", key: "test-biz-key-sim", metadata: { baseURL, managementKey } });
  for (let minute = 0; minute < MINUTES_PER_DAY; minute++) {
    clock = start + minute * MINUTE;
    const res = await usage(getAuth);
    assert.equal(res.error, undefined, `unexpected error at minute ${minute}: ${res.error}`);
    assert.ok(Array.isArray(res.windows) && res.windows.length > 0);
  }

  const counts = {};
  for (const [authIndex, urlMap] of byCredentialAndUrl.entries()) {
    counts[authIndex] = Object.fromEntries(urlMap.entries());
  }
  const timestamps = Object.fromEntries(timestampsByCredential.entries());
  return { counts, timestamps };
}

test("24h request-volume simulation (S1-S7): idle backoff, active parity, legacy parity, and multi-credential stagger", async () => {
  const baselineMode = process.env.SIM_BASELINE === "1";

  // S1: Claude idle (constant counters, no passive signals).
  const s1 = await simulateDay(() => [{
    provider: "claude",
    disabled: false,
    auth_index: "claude-s1",
    name: "claude-s1",
    label: "S1",
    success: 10,
    failed: 1,
  }]);
  const s1Usage = s1.counts["claude-s1"]?.[claudeUsageURL + "?cedar_ember=1"] ?? 0;
  const s1Profile = s1.counts["claude-s1"]?.[claudeProfileURL] ?? 0;

  // S2: Claude active (counter increments every minute, passive signals always fresh).
  const s2 = await simulateDay((at, minute) => [{
    provider: "claude",
    disabled: false,
    auth_index: "claude-s2",
    name: "claude-s2",
    label: "S2",
    success: 10 + minute,
    failed: 0,
    quota: claudeSignalsAt(at),
  }]);
  const s2Usage = s2.counts["claude-s2"]?.[claudeUsageURL + "?cedar_ember=1"] ?? 0;
  const s2Profile = s2.counts["claude-s2"]?.[claudeProfileURL] ?? 0;

  // S3: Claude intermittent (10 minutes of traffic every 2 hours, then 110 minutes idle).
  const s3 = await simulateDay((_at, minute) => {
    const block = Math.floor(minute / 120);
    const offset = minute % 120;
    const success = 10 + block * 10 + Math.min(offset + 1, 10);
    const lastActiveAt = start + (block * 120 + Math.min(offset, 9)) * MINUTE;
    return [{
      provider: "claude",
      disabled: false,
      auth_index: "claude-s3",
      name: "claude-s3",
      label: "S3",
      success,
      failed: 0,
      quota: claudeSignalsAt(lastActiveAt),
    }];
  });
  const s3Usage = s3.counts["claude-s3"]?.[claudeUsageURL + "?cedar_ember=1"] ?? 0;
  const s3Profile = s3.counts["claude-s3"]?.[claudeProfileURL] ?? 0;

  // S4: Codex idle (constant counters, no passive signals).
  const s4 = await simulateDay(() => [{
    provider: "codex",
    disabled: false,
    auth_index: "codex-s4",
    name: "codex-s4",
    label: "S4",
    success: 10,
    failed: 1,
  }]);
  const s4Usage = s4.counts["codex-s4"]?.[codexUsageURL] ?? 0;
  const s4Credits = s4.counts["codex-s4"]?.[codexCreditsURL] ?? 0;

  // S5: Codex active (counter increments every minute, passive signals always fresh).
  const s5 = await simulateDay((at, minute) => [{
    provider: "codex",
    disabled: false,
    auth_index: "codex-s5",
    name: "codex-s5",
    label: "S5",
    success: 10 + minute,
    failed: 0,
    quota: codexSignalsAt(at),
  }]);
  const s5Usage = s5.counts["codex-s5"]?.[codexUsageURL] ?? 0;
  const s5Credits = s5.counts["codex-s5"]?.[codexCreditsURL] ?? 0;

  // S6: Legacy CPA (no success/failed fields), Claude idle.
  const s6 = await simulateDay(() => [{
    provider: "claude",
    disabled: false,
    auth_index: "claude-s6",
    name: "claude-s6",
    label: "S6",
  }]);
  const s6Usage = s6.counts["claude-s6"]?.[claudeUsageURL + "?cedar_ember=1"] ?? 0;
  const s6Profile = s6.counts["claude-s6"]?.[claudeProfileURL] ?? 0;

  // S7: 3 idle Claude credentials on the same CPA; verify staggered 30-minute refresh times.
  const s7Ids = ["claude-1", "claude-4", "claude-2"];
  const s7 = await simulateDay(() => s7Ids.map(id => ({
    provider: "claude",
    disabled: false,
    auth_index: id,
    name: id,
    label: id,
    success: 5,
    failed: 0,
  })));
  const s7Usage = Object.fromEntries(s7Ids.map(id => [id, s7.counts[id]?.[claudeUsageURL + "?cedar_ember=1"] ?? 0]));
  const s7FirstRefreshMin = Object.fromEntries(s7Ids.map(id => [
    id,
    ((s7.timestamps[id]?.[1] ?? NaN) - start) / MINUTE,
  ]));

  if (process.env.SIM_DUMP === "1") {
    console.log("SIM_RESULT=" + JSON.stringify({
      S1: { usage: s1Usage, profile: s1Profile },
      S2: { usage: s2Usage, profile: s2Profile },
      S3: { usage: s3Usage, profile: s3Profile },
      S4: { usage: s4Usage, credits: s4Credits },
      S5: { usage: s5Usage, credits: s5Credits },
      S6: { usage: s6Usage, profile: s6Profile },
      S7: { usage: s7Usage, firstRefreshMin: s7FirstRefreshMin },
    }));
  }

  if (baselineMode) return;

  // Acceptance thresholds from plan.
  assert.ok(s1Usage < 60, `S1 idle Claude usage=${s1Usage} must be < 60`);
  assert.equal(s1Profile, 1);

  assert.ok(Math.abs(s2Usage - 48) <= 4.8, `S2 active Claude usage=${s2Usage} must stay within +-10% of baseline 48`);
  assert.equal(s2Profile, 1);

  assert.ok(s3Usage < 90, `S3 intermittent Claude usage=${s3Usage} should drop sharply from ~252 baseline`);
  assert.equal(s3Profile, 1);

  assert.ok(s4Usage < 60, `S4 idle Codex wham/usage=${s4Usage} must be < 60`);
  assert.ok(s4Credits < 60, `S4 idle Codex credits=${s4Credits} must be < 60`);

  assert.equal(s5Usage, 0, "S5 active Codex with fresh signals makes 0 wham/usage calls");
  assert.ok(Math.abs(s5Credits - 48) <= 4.8, `S5 active Codex credits=${s5Credits} must stay within +-10% of baseline 48`);

  assert.equal(s6Usage, 288, "S6 legacy CPA without counters must match baseline 288");
  assert.equal(s6Profile, 1);

  const refreshMinutes = Object.values(s7FirstRefreshMin);
  for (const id of s7Ids) {
    assert.ok(s7Usage[id] < 60, `S7 ${id} usage=${s7Usage[id]} must be < 60`);
    assert.ok(s7FirstRefreshMin[id] >= 27 && s7FirstRefreshMin[id] <= 30,
      `S7 ${id} first refresh at ${s7FirstRefreshMin[id]}m must lie in [27, 30]`);
  }
  assert.equal(new Set(refreshMinutes).size, 3,
    `S7 30-minute refresh times must be pairwise distinct, got ${JSON.stringify(s7FirstRefreshMin)}`);
});
