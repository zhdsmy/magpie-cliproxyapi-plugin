import assert from "node:assert/strict";
import test from "node:test";
import plugin, { _internal } from "../index.ts";
import { UsageError } from "../src/http.ts";

test("UsageError instances only define permanent and stale until upstream fields are assigned", () => {
  const err = new UsageError("temporary");
  assert.equal(err instanceof Error, true);
  assert.equal(err.message, "temporary");
  assert.equal(err.permanent, false);
  assert.equal(err.stale, true);
  const baseErrorProps = new Set(Object.getOwnPropertyNames(new Error("base")));
  assert.deepEqual(Object.keys(err), ["permanent", "stale"]);
  assert.deepEqual(
    Object.getOwnPropertyNames(err).filter(key => !baseErrorProps.has(key)),
    ["permanent", "stale"],
  );
  assert.equal(Object.hasOwn(err, "upstreamStatus"), false);
  assert.equal(Object.hasOwn(err, "retryAfter"), false);

  const permanent = new UsageError("rejected", { permanent: true, stale: false });
  assert.equal(permanent.permanent, true);
  assert.equal(permanent.stale, false);
  assert.deepEqual(Object.keys(permanent), ["permanent", "stale"]);
  assert.equal(Object.hasOwn(permanent, "upstreamStatus"), false);
  assert.equal(Object.hasOwn(permanent, "retryAfter"), false);

  err.upstreamStatus = 429;
  err.retryAfter = 60_000;
  assert.deepEqual(Object.keys(err), ["permanent", "stale", "upstreamStatus", "retryAfter"]);
});

test("usage hook keeps function name 'usage' with fableExcluded attached", async () => {
  const hooks = await plugin();
  assert.equal(hooks.auth.usage.name, "usage");
  assert.equal(typeof hooks.auth.usage.fableExcluded, "function");

  const direct = _internal.createUsage();
  assert.equal(direct.name, "usage");
  assert.equal(typeof direct.fableExcluded, "function");
});
