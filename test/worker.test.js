import test from "node:test";
import assert from "node:assert/strict";
import { callsInText, fromWorkersAi, neuronsFor, settings, toWorkersAi } from "../worker/src/index.js";

test("settings read env with defaults", () => {
  const s = settings({ MODELS: "a, b", DAILY_NEURONS: "100" });
  assert.deepEqual(s.models, ["a", "b"]);
  assert.equal(s.neurons, 100);
  assert.equal(settings({}).maxTokens, 1024);
});

test("toWorkersAi turns earlier tool calls into JSON text", () => {
  const out = toWorkersAi([
    { role: "assistant", content: "", tool_calls: [{ function: { name: "x", arguments: '{"a":1}' } }] },
    { role: "tool", content: "r", tool_call_id: "1", name: "x" },
  ]);
  assert.equal(out[0].content, '{"name":"x","parameters":{"a":1}}');
  assert.equal(out[1].role, "tool");
});

test("fromWorkersAi reads the classic shape with usage", () => {
  const r = fromWorkersAi({ response: "", tool_calls: [{ name: "x", arguments: { a: 1 } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }, ["x"]);
  assert.equal(r.tool_calls[0].arguments, '{"a":1}');
  assert.equal(r.finish_reason, "tool_calls");
  assert.deepEqual(r.usage, { input_tokens: 10, output_tokens: 2, total_tokens: 12 });
});

test("fromWorkersAi reads the OpenAI shape and drops think blocks", () => {
  const r = fromWorkersAi({ choices: [{ message: { content: "<think>hm</think>Hello" }, finish_reason: "stop" }] }, []);
  assert.equal(r.content, "Hello");
  assert.equal(r.usage, null);
});

test("a tool call written as text is recovered", () => {
  assert.deepEqual(callsInText('{"name": "x", "parameters": {"a": 1}}', ["x"]), [{ name: "x", arguments: '{"a":1}' }]);
  assert.deepEqual(callsInText("just words", ["x"]), []);
  assert.deepEqual(callsInText('{"name": "y", "parameters": {}}', ["x"]), [], "only offered tools");
});

test("neuronsFor uses the model's rates", () => {
  assert.equal(neuronsFor("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { input_tokens: 1e6, output_tokens: 0 }), 26668);
  assert.ok(neuronsFor("unknown", null, 1024) > 0, "no usage still counts");
});
