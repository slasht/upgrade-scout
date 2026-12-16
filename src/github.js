// A small client for GitHub's public REST API. No token is needed for public repos; with
// GITHUB_TOKEN set, the hourly quota is higher (60 an hour without, 5,000 with).

export class GitHubError extends Error {
  /**
   * :param message: What went wrong, in words the model can act on.
   * :param errorType: A short type for the span's error.type, such as "not_found" or "rate_limited".
   * :param meta: {status, rateRemaining, rateReset}.
   */
  constructor(message, errorType, meta = {}) {
    super(message);
    this.name = "GitHubError";
    this.errorType = errorType;
    this.meta = meta;
  }
}

/**
 * Make a GitHub client.
 *
 * :param options: {token, fetchImpl, baseUrl}.
 * :return: {get(path) -> {data, meta}}.
 */
export function githubClient({ token = "", fetchImpl = fetch, baseUrl = "https://api.github.com" } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "upgrade-scout",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  return {
    authenticated: Boolean(token),
    async get(path) {
      const res = await fetchImpl(`${baseUrl}${path}`, { headers });
      const meta = {
        status: res.status,
        rateRemaining: numberOrNull(res.headers.get("x-ratelimit-remaining")),
        rateReset: numberOrNull(res.headers.get("x-ratelimit-reset")),
      };
      if (res.ok) return { data: await res.json(), meta };
      const body = await res.text().catch(() => "");
      if ((res.status === 403 || res.status === 429) && (meta.rateRemaining === 0 || /rate limit/i.test(body))) {
        throw new GitHubError(`GitHub rate limit reached (${res.status}).`, "rate_limited", meta);
      }
      if (res.status === 404) throw new GitHubError(`Not found on GitHub: ${path}`, "not_found", meta);
      throw new GitHubError(`GitHub answered ${res.status} for ${path}`, `http_${res.status}`, meta);
    },
  };
}

function numberOrNull(value) {
  const n = Number(value);
  return value != null && Number.isFinite(n) ? n : null;
}
