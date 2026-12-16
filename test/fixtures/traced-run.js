// Child process for test/sentry-envelope.test.js: one scripted run with Sentry on.
import { parseArgs, runScout } from "../../src/cli.js";
import { flushTracing, initTracing } from "../../src/tracing.js";
import { compareBody, fakeGitHub, scriptedModel } from "../helpers.js";

if (!initTracing(process.env)) throw new Error("Sentry did not start");
const fetchImpl = fakeGitHub({
  "/repos/a/b/compare/v1...v2": compareBody(["feat!: remove x (#7)", "fix: y (#8)"]),
});
const model = scriptedModel([
  { tool_calls: [["compare_versions", { repo: "a/b", base: "v1", head: "v2" }]], input: 1200, output: 30 },
  { content: "## Upgrade a/b v1 -> v2\n- x removed (#7)", input: 2400, output: 120 },
]);
const out = await runScout(parseArgs(["a/b", "v1", "v2"]), { env: {}, fetchImpl, model, conversationId: "conv-test-1" });
await flushTracing();
console.log(JSON.stringify({ ok: out.ok }));
