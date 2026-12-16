// With a DSN, the spans really leave the process as Sentry envelopes. A local HTTP server
// stands in for Sentry and the test reads what arrives.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

function receiver() {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let buf = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") buf = gunzipSync(buf);
      bodies.push(buf.toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, bodies, port: server.address().port })));
}

test("a traced run sends the agent, chat and tool spans to Sentry", async () => {
  const { server, bodies, port } = await receiver();
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/traced-run.js", import.meta.url))], {
    env: { ...process.env, SENTRY_DSN: `http://abc123@127.0.0.1:${port}/1` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  server.close();
  assert.equal(code, 0, err);
  assert.match(out, /"ok":true/);

  const items = bodies.flatMap((b) => b.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)));
  const spans = [];
  for (const item of items) {
    if (item.type === "transaction" || item.spans) {
      spans.push({ op: item.contexts?.trace?.op, data: item.contexts?.trace?.data || {} });
      for (const s of item.spans || []) spans.push({ op: s.op, data: s.data || {} });
    }
    for (const s of item.items || []) spans.push({ op: s.attributes?.["sentry.op"]?.value, data: Object.fromEntries(Object.entries(s.attributes || {}).map(([k, v]) => [k, v?.value ?? v])) });
  }
  const ops = spans.map((s) => s.op);
  if (process.env.SHOW_ENVELOPES) console.log(JSON.stringify(items, null, 1).slice(0, 6000));
  for (const op of ["upgrade_scout.run", "gen_ai.invoke_agent", "gen_ai.chat", "gen_ai.execute_tool"]) {
    assert.ok(ops.includes(op), `missing ${op} in ${JSON.stringify(ops)}`);
  }
  const chat = spans.find((s) => s.op === "gen_ai.chat" && s.data["gen_ai.usage.input_tokens"] === 1200);
  assert.ok(chat, "chat span with token counts");
  assert.equal(chat.data["gen_ai.request.model"], "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  const tool = spans.find((s) => s.op === "gen_ai.execute_tool");
  assert.equal(tool.data["gen_ai.tool.name"], "compare_versions");
  const agent = spans.find((s) => s.op === "gen_ai.invoke_agent");
  assert.equal(agent.data["upgrade_scout.breaking_prs_cited"], 1);
});
