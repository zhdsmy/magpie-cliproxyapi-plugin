import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import plugin from "../index.ts";

const baseURL = "https://cpa.example.invalid";
const bizKey = "test-biz-key-filter-LEAKCHECK";
const managementKey = "test-mgmt-key-filter-LEAKCHECK";
const profileURL = "https://api.anthropic.com/api/oauth/profile";
const auth = (extra = {}) => ({ type: "api", key: bizKey, metadata: { baseURL, ...extra } });

function mockModels(t, ids, { onFetch } = {}) {
  const calls = [];
  const mocked = t.mock.method(globalThis, "fetch", async (url, init) => {
    const href = String(url);
    calls.push({ url: href, init });
    if (onFetch) {
      const override = await onFetch(href, init);
      if (override) return override;
    }
    const headers = new Headers(init?.headers);
    if (headers.has("anthropic-version")) {
      return Response.json({
        data: ids.map(id => ({ id, type: "model", display_name: "Name " + id })),
        has_more: false,
      });
    }
    return Response.json({
      object: "list",
      data: ids.map(id => ({ id, object: "model", owned_by: id.startsWith("gpt-") ? "openai" : "anthropic" })),
    });
  });
  t.after(() => mocked.mock.restore());
  return { calls, restore: () => mocked.mock.restore() };
}

function runAdversarialFilter(t, payload, hangTimeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const helper = fileURLToPath(new URL("./model-filter-adversarial.mjs", import.meta.url));
    const child = spawn(process.execPath, [helper, JSON.stringify(payload)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    t.after(cleanup);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", err => finish(err));
    child.on("close", (code, signal) => {
      if (timedOut) {
        finish(new Error(`Adversarial modelFilter hung past ${hangTimeoutMs}ms watchdog (possible catastrophic backtracking)`));
        return;
      }
      if (code !== 0) {
        finish(new Error(`Adversarial modelFilter child failed (code=${code}, signal=${signal}): ${stderr}`));
        return;
      }
      try {
        finish(null, JSON.parse(stdout));
      } catch (err) {
        finish(err);
      }
    });
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, hangTimeoutMs);
  });
}

test("modelFilter prompt validates length, control characters and empty exclusions, and omits empty metadata", async () => {
  const method = (await plugin()).auth.methods[0];
  const routingIndex = method.prompts.findIndex(p => p.key === "modelRouting");
  const prompt = method.prompts[routingIndex + 1];
  assert.equal(prompt.key, "modelFilter");
  assert.equal(prompt.type, "text");

  for (const empty of [undefined, "", "   "]) {
    assert.equal(prompt.validate(empty), undefined);
    const result = await method.authorize({ baseURL, businessKey: bizKey, modelFilter: empty });
    assert.equal(result.type, "success");
    assert.equal(Object.hasOwn(result.metadata, "modelFilter"), false);
  }

  const valid = "  claude-*, gpt-*, !*-legacy  ";
  assert.equal(prompt.validate(valid), undefined);
  const ok = await method.authorize({ baseURL, businessKey: bizKey, modelFilter: valid });
  assert.equal(ok.type, "success");
  assert.equal(ok.metadata.modelFilter, "claude-*, gpt-*, !*-legacy");

  const maxLen = "a".repeat(500);
  assert.equal(prompt.validate(maxLen), undefined);
  assert.equal((await method.authorize({ baseURL, businessKey: bizKey, modelFilter: maxLen })).type, "success");

  const invalidCases = [
    ["too long", "a".repeat(501)],
    ["too long spaces", " ".repeat(501)],
    ["NUL control char", "claude-\x00*"],
    ["LF control char", "claude-*\n"],
    ["CR control char", "\rclaude-*"],
    ["TAB control char", "\t"],
    ["DEL control char", "claude-\x7f*"],
    ["bare bang", "!"],
    ["spaced bang", " ! "],
    ["trailing bare bang", "claude-*, !"],
    ["leading bare bang", "! , gpt-*"],
  ];
  for (const [label, value] of invalidCases) {
    const promptError = prompt.validate(value);
    assert.equal(typeof promptError, "string", label + " validate");
    assert.ok(promptError.length > 0, label + " validate non-empty");
    const result = await method.authorize({ baseURL, businessKey: bizKey, managementKey, modelFilter: value });
    assert.equal(result.type, "failed", label + " authorize");
    assert.equal(result.error, promptError, label + " error matches validate");
    assert.ok(!result.error.includes(bizKey) && !result.error.includes(managementKey));
  }
});

test("modelFilter supports include, exclude, exclusion precedence, case-insensitivity and literal special chars", async t => {
  const catalog = [
    "claude-sonnet-4-6",
    "claude-opus-4-6",
    "claude-opus-4-6[1m]",
    "claude-haiku-legacy",
    "gpt-5",
    "gpt-5-mini",
    "gemini-2.5-pro",
    "claude-fable-5-dd-cloaked",
  ];
  const discover = async modelFilter => {
    const { restore } = mockModels(t, catalog);
    try {
      return Object.keys(await (await plugin()).provider.models({}, {
        auth: auth(modelFilter === undefined ? {} : { modelFilter }),
      }));
    } finally {
      restore();
    }
  };

  // Unset or blank matches baseline (all except built-in cloaking prefix).
  const baseline = catalog.slice(0, -1);
  assert.deepEqual(await discover(undefined), baseline);
  assert.deepEqual(await discover("   "), baseline);
  assert.deepEqual(await discover(", ,"), baseline);

  // Include rules require matching at least one rule.
  assert.deepEqual(await discover("claude-sonnet-*, gpt-5"), ["claude-sonnet-4-6", "gpt-5"]);

  // Exclude-only rules keep everything else.
  assert.deepEqual(await discover("!*-legacy, !gemini-*"), [
    "claude-sonnet-4-6", "claude-opus-4-6", "claude-opus-4-6[1m]", "gpt-5", "gpt-5-mini",
  ]);

  // Exclusion takes precedence over inclusion regardless of rule order.
  assert.deepEqual(await discover("claude-*, !*opus*, !*-legacy"), ["claude-sonnet-4-6"]);
  assert.deepEqual(await discover("!*opus*, claude-*, ! *-legacy"), ["claude-sonnet-4-6"]);

  // Case-insensitive matching.
  assert.deepEqual(await discover("CLAUDE-*, !*SONNET*, !*LEGACY"), ["claude-opus-4-6", "claude-opus-4-6[1m]"]);

  // Regex metacharacters like [1m], . and ? are treated literally, not as regexes.
  assert.deepEqual(await discover("*[1m], gemini-2.5-*"), ["claude-opus-4-6[1m]", "gemini-2.5-pro"]);
  assert.deepEqual(await discover("gpt-?"), []);

  // Built-in cloaking prefix is never re-included even by wildcard "*".
  assert.deepEqual(await discover("*"), baseline);
  assert.deepEqual(await discover("claude-fable-*"), []);

  // Repeated wildcards against a backtracking-adversarial ID (C(80, 40) paths for naive
  // regex/recursive matchers). Run in a child process with a hang watchdog (not a speed
  // benchmark) so a regression to synchronous backtracking is killed and fails in bounded time.
  const adversarial = "x" + "a".repeat(80);
  const matching = "a".repeat(80) + "xa";
  assert.deepEqual(
    await runAdversarialFilter(t, {
      catalog: [adversarial, matching],
      modelFilter: "*a".repeat(40) + "x*a",
    }),
    [matching],
  );
});

test("modelFilter stacks with per-account Fable exclusion and does not alter quota windows", async t => {
  const catalog = ["claude-sonnet-4-6", "claude-fable-5", "claude-fable-5-dd-cloaked", "gpt-5"];
  const now = Date.now();
  const proProfile = {
    organization: { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" },
  };
  const proUsage = {
    five_hour: { utilization: 20, resets_at: new Date(now + 3_600_000).toISOString() },
    seven_day: { utilization: 40, resets_at: new Date(now + 86_400_000).toISOString() },
    limits: [
      { kind: "session", group: "session", percent: 20, resets_at: new Date(now + 3_600_000).toISOString(), scope: null },
      { kind: "weekly_all", group: "weekly", percent: 40, resets_at: new Date(now + 86_400_000).toISOString(), scope: null },
    ],
  };
  const onFetch = async (url, init) => {
    if (url.includes("/routing/model-definitions/")) return Response.json({ models: [] });
    if (url.endsWith("/credentials")) {
      return Response.json({ files: [{ provider: "claude", disabled: false, auth_index: "pro-one", name: "pro-one", label: "Pro" }] });
    }
    if (url.endsWith("/requests/api-call")) {
      const body = JSON.parse(init.body);
      return Response.json({ status_code: 200, body: JSON.stringify(body.url === profileURL ? proProfile : proUsage) });
    }
  };

  // Filter keeps claude-* (including Fable); built-in Pro-without-Fable exclusion still removes claude-fable-5.
  {
    const { restore } = mockModels(t, catalog, { onFetch });
    try {
      const instance = await plugin();
      const filteredAuth = auth({ managementKey, modelFilter: "claude-*" });
      const models = await instance.provider.models({}, { auth: filteredAuth });
      assert.deepEqual(Object.keys(models), ["claude-sonnet-4-6"]);

      // Quota windows are unaffected by modelFilter.
      const quota = await instance.auth.usage(() => filteredAuth);
      assert.equal(quota.plan, "Pro");
      assert.deepEqual(quota.windows.map(w => w.name), ["5 hours", "7 days", "7 days · Fable"]);
      assert.equal(quota.windows[0].used, 20);
      assert.equal(quota.windows[1].used, 40);
    } finally {
      restore();
    }
  }

  // If modelFilter already removes every Fable model, models() skips the Fable usage/profile check completely.
  {
    const { calls, restore } = mockModels(t, catalog, { onFetch });
    try {
      const instance = await plugin();
      const models = await instance.provider.models({}, { auth: auth({ managementKey, modelFilter: "claude-sonnet-*" }) });
      assert.deepEqual(Object.keys(models), ["claude-sonnet-4-6"]);
      assert.equal(calls.filter(c => c.url.endsWith("/credentials") || c.url.endsWith("/requests/api-call")).length, 0);
    } finally {
      restore();
    }
  }
});
