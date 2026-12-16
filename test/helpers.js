// Fakes for the tests: a GitHub API made of routes, and a model that plays a script.

/** A Response-like object. */
export function reply(status, body, headers = {}) {
  const h = new Map(Object.entries({ "x-ratelimit-remaining": "50", "x-ratelimit-reset": "1800000000", ...headers }));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => h.get(k.toLowerCase()) ?? null },
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/**
 * A fetch for api.github.com from a route table: {"/repos/a/b/releases?per_page=30": body | fn}.
 * Unknown paths answer 404. Every call is logged in fetchImpl.calls.
 */
export function fakeGitHub(routes) {
  const fetchImpl = async (url) => {
    const path = url.replace("https://api.github.com", "");
    fetchImpl.calls.push(path);
    const route = routes[path];
    if (route === undefined) return reply(404, { message: "Not Found" });
    return typeof route === "function" ? route(path) : reply(200, route);
  };
  fetchImpl.calls = [];
  return fetchImpl;
}

/** A compare response with these commit messages (oldest first). */
export function compareBody(messages, total = messages.length, files = []) {
  return {
    total_commits: total,
    commits: messages.map((m, i) => ({ sha: `${String(i).padStart(7, "0")}abcdef`, commit: { message: m } })),
    files,
  };
}

/**
 * A model that answers from a script. Each entry is {tool_calls: [[name, args]]} or {content}.
 * It records what it was sent.
 */
export function scriptedModel(script, { model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" } = {}) {
  let i = 0;
  const client = {
    model,
    provider: "cloudflare_workers_ai",
    sent: [],
    async chat({ messages, tools }) {
      client.sent.push({ messages: structuredClone(messages), tools });
      const step = script[Math.min(i, script.length - 1)];
      i += 1;
      const calls = (step.tool_calls || []).map(([name, args], n) => ({ id: `c${i}_${n}`, name, arguments: JSON.stringify(args) }));
      return {
        model,
        content: step.content || "",
        tool_calls: calls,
        finish_reason: calls.length ? "tool_calls" : "stop",
        usage: { input_tokens: step.input ?? 1000, output_tokens: step.output ?? 50, total_tokens: (step.input ?? 1000) + (step.output ?? 50) },
        neurons: 30,
        model_ms: 5,
        requestBytes: 100,
      };
    },
  };
  return client;
}
