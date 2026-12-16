// upgrade-scout-model: a small JSON endpoint in front of Cloudflare Workers AI.
//
//   GET  /            health and the allowed models
//   POST /chat        {model?, messages, tools?, max_tokens?}
//                  -> {model, content, tool_calls: [{id, name, arguments}], finish_reason, usage}
//
// The client (the Upgrade Scout agent) keeps the conversation in OpenAI's shape. This Worker
// turns it into the shape Workers AI accepts, runs the model, and returns the reply with the
// model's own token counts, so the agent can put real numbers on its Sentry spans.
//
// Limits: only the models in MODELS, a body size limit, our own max_tokens cap, a daily cap of
// calls per visitor (a salted hash of the IP, never the IP), and a daily cap of Workers AI
// "neurons" in total, counted from each reply's real token counts, so the account stays inside
// the free daily allocation. The counts live in a Durable Object.
// It never logs or stores prompts or replies.

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

/** Read a positive integer setting, or the fallback. */
function intSetting(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The Worker's settings from env, with defaults.
 *
 * :param env: The Worker env.
 * :return: {models, perIp, neurons, maxTokens, maxBody}.
 */
export function settings(env) {
  const models = String(env.MODELS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    models: models.length ? models : ["@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
    perIp: intSetting(env.PER_IP_DAILY, 150),
    neurons: intSetting(env.DAILY_NEURONS, 5000),
    maxTokens: intSetting(env.MAX_TOKENS, 1024),
    maxBody: intSetting(env.MAX_BODY_BYTES, 120000),
  };
}

/** Workers AI neurons per million tokens [input, output], from Cloudflare's pricing page. */
export const NEURONS_PER_M = {
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [26668, 204805],
  "@cf/mistralai/mistral-small-3.1-24b-instruct": [31876, 50488],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [24545, 77273],
};

/**
 * The neurons one call used, from its token counts. Unknown models count at the highest rate.
 *
 * :param model: The model id.
 * :param usage: {input_tokens, output_tokens} or null.
 * :param maxTokens: The output cap, used when the model reported no usage.
 * :return: Neurons, rounded up.
 */
export function neuronsFor(model, usage, maxTokens = 1024) {
  const [inRate, outRate] = NEURONS_PER_M[model] || [31876, 204805];
  const input = usage ? usage.input_tokens : 8000;
  const output = usage ? usage.output_tokens : maxTokens;
  return Math.ceil((input * inRate + output * outRate) / 1e6);
}

/** A JSON reply. */
function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, "Cache-Control": "no-store" } });
}

/** Today's date in UTC, the unit of the daily caps. */
export function today(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** A salted SHA-256 of the IP and day, so the counts never hold an IP. */
export async function hashIp(ip, day, salt = "") {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}|${day}|${ip}`));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * OpenAI-shaped messages to messages Workers AI accepts. An earlier assistant tool call
 * becomes the JSON text the model itself would write; a tool result keeps role "tool".
 *
 * :param messages: OpenAI messages.
 * :return: Workers AI messages.
 */
export function toWorkersAi(messages) {
  return messages.map((m) => {
    const content = typeof m.content === "string" ? m.content : "";
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((tc) => {
        let parameters = {};
        try { parameters = JSON.parse(tc.function?.arguments || "{}"); } catch { parameters = {}; }
        return JSON.stringify({ name: tc.function?.name, parameters });
      });
      return { role: "assistant", content: [content, ...calls].filter(Boolean).join("\n") };
    }
    if (m.role === "tool") return { role: "tool", content: content || "(empty)", tool_call_id: m.tool_call_id, name: m.name };
    return { role: ["system", "user", "assistant"].includes(m.role) ? m.role : "user", content };
  });
}

/**
 * Some models write a tool call as JSON text instead of a structured call. Find such calls.
 *
 * :param text: The model's reply text.
 * :param names: The tool names on offer.
 * :return: [{name, arguments}] (arguments as a JSON string), possibly empty.
 */
export function callsInText(text, names) {
  const out = [];
  const source = String(text || "").replace(/<\|python_tag\|>/g, "").trim();
  const candidates = [];
  try { candidates.push(JSON.parse(source)); } catch {
    for (const line of source.split(/\n|;(?=\s*\{)/)) {
      try { candidates.push(JSON.parse(line.trim())); } catch { /* not JSON */ }
    }
  }
  for (const c of candidates.flat()) {
    const name = c?.name || c?.function?.name;
    const args = c?.parameters ?? c?.arguments ?? c?.function?.arguments ?? {};
    if (name && names.includes(name)) out.push({ name, arguments: typeof args === "string" ? args : JSON.stringify(args) });
  }
  return out;
}

/**
 * A Workers AI result in our reply shape.
 *
 * :param result: The native result.
 * :param names: The tool names on offer.
 * :return: {content, tool_calls, finish_reason, usage}.
 */
export function fromWorkersAi(result, names) {
  // Newer models answer in OpenAI's shape (choices[0].message); older ones as {response, tool_calls}.
  const message = result?.choices?.[0]?.message;
  let content = message ? message.content : result?.response;
  if (content && typeof content !== "string") content = JSON.stringify(content);
  content = String(content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  let calls = (message?.tool_calls || result?.tool_calls || []).map((tc) => {
    const name = tc.function?.name || tc.name;
    const args = tc.function?.arguments ?? tc.arguments ?? {};
    return { name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
  }).filter((tc) => tc.name);
  if (!calls.length && names.length) {
    calls = callsInText(content, names);
    if (calls.length) content = "";
  }
  const u = result?.usage || {};
  const input = Number(u.prompt_tokens ?? u.input_tokens);
  const output = Number(u.completion_tokens ?? u.output_tokens);
  const usage = Number.isFinite(input) && Number.isFinite(output)
    ? { input_tokens: input, output_tokens: output, total_tokens: input + output }
    : null;
  return {
    content,
    tool_calls: calls.map((tc, i) => ({ id: `call_${i}_${crypto.randomUUID().slice(0, 8)}`, ...tc })),
    finish_reason: calls.length ? "tool_calls" : (result?.choices?.[0]?.finish_reason || "stop"),
    usage,
  };
}

async function limiter(env, path, body) {
  const stub = env.LIMITER.get(env.LIMITER.idFromName("global"));
  const res = await stub.fetch(`https://limiter/${path}`, { method: "POST", body: JSON.stringify(body) });
  return res.json();
}

async function chat(request, env, config) {
  const raw = await request.text();
  if (raw.length > config.maxBody) return json(413, { error: "too_large", message: `The request is over ${config.maxBody} bytes.` });
  let body;
  try { body = JSON.parse(raw); } catch { return json(400, { error: "bad_json", message: "The request is not JSON." }); }
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 60) {
    return json(400, { error: "bad_messages", message: "The request needs 1 to 60 messages." });
  }
  const model = body.model || config.models[0];
  if (!config.models.includes(model)) return json(400, { error: "bad_model", message: `Allowed models: ${config.models.join(", ")}` });
  const day = today();
  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP") || "unknown", day, env.IP_SALT || "");
  const allowance = await limiter(env, "take", { day, ipHash, perIp: config.perIp, neurons: config.neurons });
  if (!allowance.ok) return json(429, { error: "daily_cap", message: allowance.reason });

  const tools = Array.isArray(body.tools) ? body.tools.filter((t) => t?.type === "function" && t.function?.name) : [];
  const maxTokens = Math.min(intSetting(body.max_tokens, config.maxTokens), config.maxTokens);
  const input = { messages: toWorkersAi(body.messages), max_tokens: maxTokens, temperature: 0.2, ...(tools.length ? { tools } : {}) };
  const started = Date.now();
  let result;
  try {
    result = await env.AI.run(model, input);
  } catch (error) {
    return json(502, { error: "model_error", message: String(error?.message || error).slice(0, 300) });
  }
  const modelMs = Date.now() - started;
  const reply = fromWorkersAi(result, tools.map((t) => t.function.name));
  const neurons = neuronsFor(model, reply.usage, maxTokens);
  await limiter(env, "add", { day, neurons });
  return json(200, { model, ...reply, neurons, model_ms: modelMs });
}

export default {
  async fetch(request, env) {
    const config = settings(env);
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return json(200, { name: "upgrade-scout-model", models: config.models });
    }
    if (request.method === "POST" && url.pathname === "/chat") return chat(request, env, config);
    return json(404, { error: "not_found" });
  },
};

/** Daily caps, kept as counts only: calls per salted IP hash, and neurons in total. */
export class Limiter {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS counts (key TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL)");
  }

  get(key) {
    return this.sql.exec("SELECT n FROM counts WHERE key = ?", key).toArray()[0]?.n || 0;
  }

  bump(key, day, by) {
    this.sql.exec("INSERT INTO counts (key, day, n) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET n = n + ?", key, day, by, by);
  }

  take({ day, ipHash, perIp, neurons }) {
    this.sql.exec("DELETE FROM counts WHERE day <> ?", day);
    const used = this.get(`neurons:${day}`);
    if (used >= neurons) return { ok: false, reason: `Today's free model allowance (${neurons} neurons) is used up. Try again after 00:00 UTC.` };
    if (this.get(`ip:${ipHash}`) >= perIp) return { ok: false, reason: `You have used today's ${perIp} free model calls.` };
    this.bump(`ip:${ipHash}`, day, 1);
    return { ok: true, used };
  }

  add({ day, neurons }) {
    this.bump(`neurons:${day}`, day, Math.max(0, Math.ceil(Number(neurons) || 0)));
    return { ok: true };
  }

  async fetch(request) {
    const body = await request.json();
    const path = new URL(request.url).pathname;
    return json(200, path === "/add" ? this.add(body) : this.take(body));
  }
}
