// The model client: calls our Worker (Cloudflare Workers AI) and returns the reply with its
// real token counts.

export const DEFAULT_MODEL_URL = "https://upgrade-scout-model.tomerregev.workers.dev";
export const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

/**
 * Workers AI list prices in USD per million tokens [input, output], from Cloudflare's pricing
 * page (December 2026). Our runs fit in the free daily allocation, so what we pay is $0; the
 * spans carry the list price so the cost of a run is visible.
 */
export const PRICE_PER_M = {
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [0.293, 2.253],
  "@cf/mistralai/mistral-small-3.1-24b-instruct": [0.351, 0.555],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [0.27, 0.85],
};

/**
 * The list-price cost of a call.
 *
 * :param model: The model id.
 * :param usage: {input_tokens, output_tokens} or null.
 * :return: {input, output, total} in USD, or null when unknown.
 */
export function costOf(model, usage) {
  const price = PRICE_PER_M[model];
  if (!price || !usage) return null;
  const input = (usage.input_tokens * price[0]) / 1e6;
  const output = (usage.output_tokens * price[1]) / 1e6;
  return { input, output, total: input + output };
}

export class ModelError extends Error {
  constructor(message, errorType, status) {
    super(message);
    this.name = "ModelError";
    this.errorType = errorType;
    this.status = status;
  }
}

/**
 * Make a model client.
 *
 * :param options: {url, model, fetchImpl}.
 * :return: {model, chat({messages, tools, maxTokens}) -> reply}.
 */
export function modelClient({ url = DEFAULT_MODEL_URL, model = DEFAULT_MODEL, fetchImpl = fetch } = {}) {
  return {
    model,
    provider: "cloudflare_workers_ai",
    async chat({ messages, tools = [], maxTokens = 1024 }) {
      const body = JSON.stringify({ model, messages, tools, max_tokens: maxTokens });
      const res = await fetchImpl(`${url.replace(/\/$/, "")}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) {
        throw new ModelError(data?.message || `Model endpoint answered ${res.status}`, data?.error || `http_${res.status}`, res.status);
      }
      return { ...data, requestBytes: body.length };
    },
  };
}
