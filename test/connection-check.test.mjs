import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import plugin from "../index.mjs";

const baseURL = "https://cpa.example.invalid";
const bizKey = "test-biz-key-check-LEAKCHECK";
const managementKey = "test-mgmt-key-check-LEAKCHECK";
const managementURL = "https://management.example.invalid/v8/management";

async function localServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}

function assertNoKeys(value) {
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes(bizKey), "business key leaked");
  assert.ok(!serialized.includes(managementKey), "management key leaked");
}

test("checkConnection prompt defaults to skip, makes 0 requests on skip, and never writes to metadata", async t => {
  const method = (await plugin()).auth.methods[0];
  const prompt = method.prompts.find(p => p.key === "checkConnection");
  assert.equal(prompt.type, "select");
  assert.equal(prompt.options[0].value, "skip");
  assert.match(prompt.options[0].label, /\(default\)/);
  assert.equal(prompt.options[1].value, "check");

  const unexpected = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected network request");
  });
  try {
    for (const checkConnection of [undefined, "skip", "other"]) {
      const result = await method.authorize({ baseURL, businessKey: bizKey, managementKey, checkConnection });
      assert.equal(result.type, "success");
      assert.equal(Object.hasOwn(result.metadata, "checkConnection"), false);
    }
    assert.equal(unexpected.mock.callCount(), 0);
  } finally {
    unexpected.mock.restore();
  }
});

test("checkConnection: check sends exactly one GET /v1/models with business key only, cancels body and never touches management", async t => {
  const calls = [];
  let cancelled = false;
  const mock = t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), init });
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(64)); },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { status: 200 });
  });
  try {
    const method = (await plugin()).auth.methods[0];
    const result = await method.authorize({
      baseURL: baseURL + "/v1/",
      businessKey: " " + bizKey + " ",
      managementKey,
      managementURL,
      checkConnection: "check",
    });
    assert.equal(result.type, "success");
    assert.equal(result.key, bizKey);
    assert.equal(Object.hasOwn(result.metadata, "checkConnection"), false);
    assert.equal(cancelled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, baseURL + "/v1/models");
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.redirect, "error");
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get("authorization"), "Bearer " + bizKey);
    assert.ok(!JSON.stringify([...headers]).includes(managementKey));
  } finally {
    mock.mock.restore();
  }
});

test("checkConnection rejects 401/403, other non-2xx, timeouts and network errors without leaking keys", async t => {
  const method = (await plugin()).auth.methods[0];

  // 401 and 403 -> business API key rejected.
  for (const status of [401, 403]) {
    let cancelled = false;
    const mock = t.mock.method(globalThis, "fetch", async () => {
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(bizKey + " " + managementKey)); controller.close(); },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { status });
    });
    const result = await method.authorize({ baseURL, businessKey: bizKey, managementKey, checkConnection: "check" });
    assert.equal(result.type, "failed");
    assert.match(result.error, /rejected/i);
    assert.ok(result.error.includes(String(status)));
    assertNoKeys(result);
    assert.equal(cancelled, true);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }

  // Other non-2xx (500, 404, 503) -> failed with HTTP status code.
  for (const status of [500, 404, 503]) {
    let cancelled = false;
    const mock = t.mock.method(globalThis, "fetch", async () => {
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("secret " + bizKey)); controller.close(); },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { status });
    });
    const result = await method.authorize({ baseURL, businessKey: bizKey, managementKey, checkConnection: "check" });
    assert.equal(result.type, "failed");
    assert.ok(result.error.includes(String(status)));
    assertNoKeys(result);
    assert.equal(cancelled, true);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }

  // Timeout -> verifies explicit 5000ms timeout and returns timeout message without leaking keys.
  {
    let timeoutMs;
    const mockTimeout = t.mock.method(AbortSignal, "timeout", ms => {
      timeoutMs = ms;
      return AbortSignal.abort(new DOMException("Timed out " + bizKey, "TimeoutError"));
    });
    const mockFetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
      init.signal.throwIfAborted();
    });
    const result = await method.authorize({ baseURL, businessKey: bizKey, managementKey, checkConnection: "check" });
    assert.equal(result.type, "failed");
    assert.equal(timeoutMs, 5_000);
    assert.match(result.error, /timed out/i);
    assertNoKeys(result);
    mockTimeout.mock.restore();
    mockFetch.mock.restore();
  }

  // Network error containing secret text -> returns generic connectivity message, zero key leak.
  {
    const mockFetch = t.mock.method(globalThis, "fetch", async () => {
      throw new TypeError("fetch failed for " + bizKey + " and " + managementKey);
    });
    const result = await method.authorize({ baseURL, businessKey: bizKey, managementKey, checkConnection: "check" });
    assert.equal(result.type, "failed");
    assert.match(result.error, /failed to connect/i);
    assertNoKeys(result);
    assert.equal(mockFetch.mock.callCount(), 1);
    mockFetch.mock.restore();
  }

  // Invalid inputs fail locally before any probe request is sent.
  {
    const mockFetch = t.mock.method(globalThis, "fetch", () => { throw new Error("must not fetch"); });
    assert.equal((await method.authorize({ baseURL: "not-a-url", businessKey: bizKey, checkConnection: "check" })).type, "failed");
    assert.equal((await method.authorize({ baseURL, businessKey: "  ", checkConnection: "check" })).type, "failed");
    assert.equal((await method.authorize({ baseURL, businessKey: bizKey, modelFilter: "!", checkConnection: "check" })).type, "failed");
    assert.equal(mockFetch.mock.callCount(), 0);
    mockFetch.mock.restore();
  }
});

test("checkConnection real HTTP: cancels streaming body on 200, rejects redirects and times out stalled servers", async t => {
  const method = (await plugin()).auth.methods[0];

  // 1) Streaming 200 server: probe succeeds promptly once headers arrive and cancels body without reading infinite stream.
  {
    const paths = [];
    const origin = await localServer(t, (req, res) => {
      paths.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":[');
      // Intentionally leave body open to prove checkConnection cancels after status.
    });
    const result = await method.authorize({
      baseURL: origin,
      businessKey: bizKey,
      managementKey,
      checkConnection: "check",
    });
    assert.equal(result.type, "success");
    assert.deepEqual(paths, [{ method: "GET", url: "/v1/models", auth: "Bearer " + bizKey }]);
    assert.equal(Object.hasOwn(result.metadata, "checkConnection"), false);
  }

  // 2) Redirect server: rejected without reaching redirect target or sending business key there.
  {
    let targetHits = 0;
    const target = await localServer(t, (_req, res) => { targetHits++; res.end("ok"); });
    const source = await localServer(t, (_req, res) => {
      res.writeHead(302, { Location: target + "/v1/models" });
      res.end();
    });
    const result = await method.authorize({ baseURL: source, businessKey: bizKey, checkConnection: "check" });
    assert.equal(result.type, "failed");
    assert.equal(targetHits, 0);
    assertNoKeys(result);
  }

  // 3) Socket reset (real network error): fails cleanly with connectivity message and no key leak.
  {
    const reset = await localServer(t, req => req.socket.destroy());
    const result = await method.authorize({ baseURL: reset, businessKey: bizKey, managementKey, checkConnection: "check" });
    assert.equal(result.type, "failed");
    assert.match(result.error, /failed to connect/i);
    assertNoKeys(result);
  }

  // 4) Stalled server: real timeout triggers promptly when timeout budget elapses.
  {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const mockTimeout = t.mock.method(AbortSignal, "timeout", ms => realTimeout(ms === 5_000 ? 40 : ms));
    const stalled = await localServer(t, () => {});
    const alive = setTimeout(() => {}, 1000);
    try {
      const result = await method.authorize({ baseURL: stalled, businessKey: bizKey, checkConnection: "check" });
      assert.equal(result.type, "failed");
      assert.match(result.error, /timed out/i);
      assertNoKeys(result);
    } finally {
      clearTimeout(alive);
      mockTimeout.mock.restore();
    }
  }
});
