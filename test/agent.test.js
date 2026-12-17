import test from "node:test";
import assert from "node:assert/strict";
import { citedPrs, normalArgs, runAgent } from "../src/agent.js";
import { githubClient } from "../src/github.js";
import { makeTools } from "../src/tools.js";
import { Recorder } from "../src/tracing.js";
import { compareBody, fakeGitHub, reply, scriptedModel } from "./helpers.js";

const REPO = "a/b";
const routes = () => ({
  "/repos/a/b/releases?per_page=30": [{ tag_name: "v2.0.0", name: "2.0", published_at: "2026-01-01T00:00:00Z" }],
  "/repos/a/b/compare/v1.0.0...v2.0.0": compareBody(["fix: a (#10)", "feat!: remove old api (#11)", "docs: b (#12)"]),
  "/repos/a/b/pulls/11": { number: 11, title: "Remove old api", labels: [{ name: "breaking" }], html_url: "https://github.com/a/b/pull/11", body: "Removes x." },
});

function run(script, fetchRoutes = routes(), deps = {}) {
  const recorder = new Recorder();
  const fetchImpl = fakeGitHub(fetchRoutes);
  const model = scriptedModel(script);
  const tools = makeTools(githubClient({ fetchImpl }));
  return runAgent({ repo: REPO, from: "v1.0.0", to: "v2.0.0" }, { model, tools, recorder, ...deps })
    .then((result) => ({ result, recorder, model, fetchImpl }));
}

test("a full run records the agent, chat and tool spans with tokens and cost", async () => {
  const { result, recorder } = await run([
    { tool_calls: [["list_releases", { repo: REPO }]], input: 1000, output: 20 },
    { tool_calls: [["compare_versions", { repo: REPO, base: "v1.0.0", head: "v2.0.0" }]], input: 2000, output: 30 },
    { tool_calls: [["get_pull_request", { repo: REPO, number: 11 }]], input: 3000, output: 25 },
    { content: "## Upgrade\n### What could break\n- Old API removed (#11)\n- See also #999", input: 4000, output: 300 },
  ]);
  assert.equal(result.stopped, "done");
  assert.deepEqual(result.usage.input_tokens, 10000);
  assert.deepEqual(result.citedPrs, [11, 999]);
  assert.deepEqual(result.unsupportedPrs, [999], "#999 was never in a tool result");

  const [root] = recorder.roots;
  assert.equal(root.op, "gen_ai.invoke_agent");
  assert.equal(root.attributes["gen_ai.agent.name"], "upgrade_scout");
  assert.equal(root.attributes["gen_ai.usage.total_tokens"], 10375);
  assert.equal(root.attributes["upgrade_scout.breaking_prs_seen"], 1);
  assert.equal(root.attributes["upgrade_scout.breaking_prs_cited"], 1);
  const chats = recorder.byOp("gen_ai.chat");
  assert.equal(chats.length, 4);
  assert.equal(chats[0].attributes["gen_ai.usage.input_tokens"], 1000);
  assert.ok(chats[0].attributes["gen_ai.cost.total_tokens"] > 0);
  assert.equal(chats[0].attributes["gen_ai.response.model"], "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  const tools = recorder.byOp("gen_ai.execute_tool");
  assert.deepEqual(tools.map((t) => t.attributes["gen_ai.tool.name"]), ["list_releases", "compare_versions", "get_pull_request"]);
  assert.equal(tools[0].attributes["github.ratelimit.remaining"], 50);
});

test("a failing tool marks its span and the model sees the error", async () => {
  const { result, recorder, model } = await run([
    { tool_calls: [["get_pull_request", { repo: REPO, number: 404 }]] },
    { content: "note" },
  ]);
  assert.equal(result.stopped, "done");
  const [span] = recorder.byOp("gen_ai.execute_tool");
  assert.equal(span.status, "error");
  assert.equal(span.attributes["error.type"], "not_found");
  assert.match(model.sent[1].messages.at(-1).content, /Not found/);
});

test("an unknown tool is a failed span, not a crash", async () => {
  const { recorder } = await run([{ tool_calls: [["delete_repo", {}]] }, { content: "note" }]);
  assert.equal(recorder.byOp("gen_ai.execute_tool")[0].attributes["error.type"], "unknown_tool");
});

test("the same call twice is answered from memory, with a decision span", async () => {
  const call = ["list_releases", { repo: REPO }];
  const { result, recorder, fetchImpl } = await run([{ tool_calls: [call] }, { tool_calls: [call] }, { content: "note" }]);
  assert.equal(result.toolCalls, 1);
  assert.equal(fetchImpl.calls.length, 1);
  const [d] = recorder.byOp("upgrade_scout.budget");
  assert.equal(d.attributes["upgrade_scout.reason"], "duplicate_call");
});

test("a GitHub rate limit stops the tools and asks for the note without tools", async () => {
  const limited = { ...routes(), "/repos/a/b/releases?per_page=30": () => reply(403, "rate limit", { "x-ratelimit-remaining": "0" }) };
  const { result, recorder, model } = await run([
    { tool_calls: [["list_releases", { repo: REPO }], ["get_pull_request", { repo: REPO, number: 11 }]] },
    { content: "Data may be incomplete." },
  ], limited);
  assert.equal(result.stopped, "done_rate_limited");
  const decisions = recorder.byOp("upgrade_scout.budget").map((d) => `${d.attributes["upgrade_scout.decision"]}:${d.attributes["upgrade_scout.reason"]}`);
  assert.deepEqual(decisions, ["skip_tool:rate_limited", "force_final:rate_limited"]);
  assert.equal(model.sent[1].tools.length, 0, "no tools offered after the limit");
  assert.equal(recorder.byOp("gen_ai.execute_tool")[0].attributes["error.type"], "rate_limited");
});

test("the token budget forces the note", async () => {
  const { result, model } = await run([
    { tool_calls: [["list_releases", { repo: REPO }]], input: 5000 },
    { content: "short note" },
  ], routes(), { maxInputTokens: 4000 });
  assert.equal(result.stopped, "done_token_budget");
  assert.equal(model.sent[1].tools.length, 0);
  assert.match(model.sent[1].messages.at(-1).content, /token budget/);
  assert.equal(model.sent[1].messages.at(-1).finalAsk, undefined, "internal marks are not sent");
});

test("the last step offers no tools", async () => {
  const { result, model } = await run([
    { tool_calls: [["list_releases", { repo: REPO }]] },
    { content: "final" },
  ], routes(), { maxSteps: 2 });
  assert.equal(result.stopped, "done_last_step");
  assert.equal(model.sent[1].tools.length, 0);
});

test("helpers", () => {
  assert.deepEqual(citedPrs("x #1 y #1 z #22"), [1, 22]);
  assert.equal(normalArgs('{"b":2,"a":1}'), normalArgs('{ "a": 1, "b": 2 }'));
});

test("a note that leaves out a breaking PR is sent back once, and the span records it", async () => {
  const { result, recorder, model } = await run([
    { tool_calls: [["compare_versions", { repo: REPO, base: "v1.0.0", head: "v2.0.0" }]] },
    { content: "## Upgrade\n### What could break\n- Some fix (#10)\n### Sources\n- #11" },
    { content: "## Upgrade\n### What could break\n- Old API removed (#11)\n- Some fix (#10)" },
  ]);
  assert.equal(result.stopped, "done");
  assert.deepEqual(result.citedPrs, [11, 10]);
  assert.match(model.sent[2].messages.at(-1).content, /What could break/);
  const ask = model.sent[2].messages.at(-1).content;
  assert.match(ask, /#11: feat!: remove old api/);
  assert.deepEqual(model.sent[2].tools, [], "the revision call offers no tools");
  const [decision] = recorder.byOp("upgrade_scout.budget");
  assert.equal(decision.attributes["upgrade_scout.decision"], "revise_note");
  assert.equal(decision.attributes["upgrade_scout.missing_breaking_pr_list"], "#11");
  const [root] = recorder.roots;
  assert.equal(root.attributes["upgrade_scout.breaking_prs_explained_first_draft"], 0);
  assert.equal(root.attributes["upgrade_scout.breaking_prs_explained"], 1);
  assert.equal(root.attributes["upgrade_scout.breaking_prs_cited"], 1);
  assert.equal(root.attributes["upgrade_scout.revised"], true);
});

test("revise: false keeps the first note", async () => {
  const { result, model } = await run([
    { tool_calls: [["compare_versions", { repo: REPO, base: "v1.0.0", head: "v2.0.0" }]] },
    { content: "## Upgrade\n- Some fix (#10)" },
  ], routes(), { revise: false });
  assert.equal(model.sent.length, 2);
  assert.deepEqual(result.citedPrs, [10]);
});

test("when the model is gone, the agent writes a plain note from the tool results", async () => {
  const { ModelError } = await import("../src/model.js");
  const recorder = new Recorder();
  const tools = makeTools(githubClient({ fetchImpl: fakeGitHub(routes()) }));
  let i = 0;
  const model = {
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", provider: "cloudflare_workers_ai",
    async chat() {
      i += 1;
      if (i === 1) return { model: this.model, content: "", tool_calls: [{ id: "c1", name: "compare_versions", arguments: JSON.stringify({ repo: REPO, base: "v1.0.0", head: "v2.0.0" }) }], finish_reason: "tool_calls", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
      throw new ModelError("Today's free model allowance is used up.", "daily_cap", 429);
    },
  };
  const result = await runAgent({ repo: REPO, from: "v1.0.0", to: "v2.0.0" }, { model, tools, recorder });
  assert.equal(result.stopped, "fallback_daily_cap");
  assert.match(result.note, /feat!: remove old api \(#11\)/);
  assert.match(result.note, /model was not available \(daily_cap\)/);
  const decisions = recorder.byOp("upgrade_scout.budget").map((d) => d.attributes["upgrade_scout.decision"]);
  assert.deepEqual(decisions, ["fallback_note"]);
  assert.equal(recorder.byOp("gen_ai.chat").at(-1).status, "error");
});
