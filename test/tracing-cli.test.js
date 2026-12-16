import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs, runScout } from "../src/cli.js";
import { Recorder, cleanAttributes, dsnFrom, formatTree, initTracing, tracingOn, withSpan } from "../src/tracing.js";
import { fakeGitHub, scriptedModel } from "./helpers.js";

test("no DSN, or a malformed one, keeps Sentry off", () => {
  assert.equal(dsnFrom({}), "");
  assert.equal(dsnFrom({ SENTRY_DSN: "not a dsn" }), "");
  assert.equal(dsnFrom({ SENTRY_DSN: "https://abc123@o1.ingest.us.sentry.io/42" }), "https://abc123@o1.ingest.us.sentry.io/42");
  assert.equal(initTracing({}), false);
  assert.equal(tracingOn(), false);
});

test("withSpan nests spans and marks a thrown error", async () => {
  const rec = new Recorder();
  await assert.rejects(withSpan(rec, { op: "outer", name: "o" }, async () => {
    await withSpan(rec, { op: "inner", name: "i", attributes: { n: 1, skip: null } }, async (s) => { s.set({ m: { a: 1 } }); });
    const e = new Error("boom");
    e.errorType = "x_failed";
    throw e;
  }));
  const [outer] = rec.roots;
  assert.equal(outer.status, "error");
  assert.equal(outer.attributes["error.type"], "x_failed");
  assert.equal(outer.children[0].op, "inner");
  assert.deepEqual(outer.children[0].attributes, { n: 1, m: '{"a":1}' });
  assert.match(formatTree(rec), /outer {2}o .*\[ERROR\]/);
});

test("cleanAttributes clips long text", () => {
  const out = cleanAttributes({ t: "x".repeat(50) }, 10);
  assert.match(out.t, /^x{10}\.\.\. \[40 more chars\]$/);
});

test("parseArgs", () => {
  const o = parseArgs(["a/b", "1.0.0", "2.0.0", "--trace", "--max-steps", "4", "--compare", "raw"]);
  assert.equal(o.repo, "a/b");
  assert.equal(o.maxSteps, 4);
  assert.equal(o.compare, "raw");
  assert.ok(parseArgs(["a/b", "1"]).error);
  assert.ok(parseArgs(["nope", "1", "2"]).error);
  assert.ok(parseArgs(["a/b", "1", "2", "--compare", "x"]).error);
  assert.ok(parseArgs(["a/b", "1", "2", "--bogus"]).error);
});

test("runScout wraps the agent in a run span and summarises", async () => {
  const out = await runScout(parseArgs(["a/b", "1", "2"]), {
    env: {},
    fetchImpl: fakeGitHub({}),
    model: scriptedModel([{ content: "## Upgrade a/b 1 -> 2\n- nothing found" }]),
  });
  assert.equal(out.ok, true);
  assert.match(out.summary, /1 model calls, 0 tool calls/);
  const [root] = out.recorder.roots;
  assert.equal(root.op, "upgrade_scout.run");
  assert.equal(root.children[0].op, "gen_ai.invoke_agent");
});

test("runScout reports a model failure instead of throwing", async () => {
  const model = { model: "m", provider: "p", chat: async () => { const e = new Error("daily cap"); e.errorType = "daily_cap"; throw e; } };
  const out = await runScout(parseArgs(["a/b", "1", "2"]), { env: {}, fetchImpl: fakeGitHub({}), model });
  assert.equal(out.ok, false);
  assert.match(out.summary, /daily cap/);
  assert.equal(out.recorder.roots[0].attributes["error.type"], "daily_cap");
});
