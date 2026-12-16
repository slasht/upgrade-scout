// The agent's tools. Each one reads public GitHub data and returns plain JSON for the model.

/** Validate "owner/name". */
function repoPath(repo) {
  const value = String(repo || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) throw toolError(`"${repo}" is not owner/name.`, "bad_arguments");
  return value;
}

function toolError(message, errorType) {
  const error = new Error(message);
  error.errorType = errorType;
  return error;
}

const enc = encodeURIComponent;

/** The other spelling of a version tag: "5.0.0" <-> "v5.0.0". */
export function otherSpelling(tag) {
  const t = String(tag || "");
  return /^v\d/.test(t) ? t.slice(1) : /^\d/.test(t) ? `v${t}` : null;
}

/**
 * The tag name the repo really uses for a version. People (and models) write "5.0.0" when the
 * tag is "v5.0.0", and the other way round. Checks the name as given first.
 *
 * :param gh: A githubClient.
 * :param repo: owner/name.
 * :param tag: The version or tag as asked.
 * :return: {tag, fixed} where fixed is true when the other spelling was used.
 */
export async function resolveTag(gh, repo, tag) {
  try {
    await gh.get(`/repos/${repo}/git/ref/tags/${enc(tag)}`);
    return { tag, fixed: false };
  } catch (error) {
    const other = otherSpelling(tag);
    if (error.errorType !== "not_found" || !other) throw error;
    await gh.get(`/repos/${repo}/git/ref/tags/${enc(other)}`);
    return { tag: other, fixed: true };
  }
}

/** Run fn(tag...) and, on a 404, again with each tag resolved to the spelling the repo uses. */
async function withTags(gh, repo, tags, fn, tagFix = true) {
  if (!tagFix) return { ...(await fn(...tags)), tagFixes: [] };
  try {
    return { ...(await fn(...tags)), tagFixes: [] };
  } catch (error) {
    if (error.errorType !== "not_found") throw error;
    const resolved = [];
    for (const t of tags) resolved.push(await resolveTag(gh, repo, t));
    if (!resolved.some((r) => r.fixed)) throw error;
    const out = await fn(...resolved.map((r) => r.tag));
    return { ...out, tagFixes: resolved.map((r, i) => (r.fixed ? `${tags[i]} -> ${r.tag}` : null)).filter(Boolean) };
  }
}

/** PR numbers named in a commit message, like "(#1234)" or "Merge pull request #1234". */
export function prNumbersIn(message) {
  const out = new Set();
  for (const m of String(message || "").matchAll(/(?:\(#|pull request #|\s#)(\d{1,6})\b/g)) out.add(Number(m[1]));
  return [...out];
}

const QUIET_TYPES = new Set(["docs", "test", "tests", "chore", "ci", "build", "style", "release", "wip"]);

/** A commit's first line as {type, scope, breaking}. Conventional Commits, else type "other". */
export function commitKind(message) {
  const text = String(message || "");
  const line = text.split("\n")[0];
  const m = /^(\w+)(?:\(([^)]*)\))?(!)?:/.exec(line);
  const breaking = Boolean(m?.[3]) || /BREAKING[ -]CHANGE/.test(text) || /^breaking\b/i.test(line);
  return { type: m ? m[1].toLowerCase() : "other", scope: m?.[2] || null, breaking };
}

/**
 * The compare view, summarised for a model: every breaking commit, counts by type, the
 * notable commits newest first, and the most-changed files. Docs, tests and chores are counted,
 * not listed.
 *
 * :param data: GitHub's compare response.
 * :param maxNotable: How many non-breaking notable commits to list.
 * :return: The summary.
 */
export function summarizeCompare(data, maxNotable = 40) {
  const commits = (data.commits || []).map((c) => {
    const message = String(c.commit?.message || "");
    return { sha: c.sha.slice(0, 7), message: message.split("\n")[0], prs: prNumbersIn(message), ...commitKind(message) };
  });
  const byType = {};
  for (const c of commits) byType[c.type] = (byType[c.type] || 0) + 1;
  const slim = ({ sha, message, prs }) => ({ sha, message, prs });
  const breaking = commits.filter((c) => c.breaking).map(slim);
  const notable = commits.filter((c) => !c.breaking && !QUIET_TYPES.has(c.type)).reverse();
  const files = [...(data.files || [])].sort((a, b) => (b.changes || 0) - (a.changes || 0));
  const total = data.total_commits ?? commits.length;
  return {
    total_commits: total,
    commits_returned: commits.length,
    partial: commits.length < total,
    breaking_prs: [...new Set(breaking.flatMap((c) => c.prs))],
    breaking,
    by_type: byType,
    notable: notable.slice(0, maxNotable).map(slim),
    notable_not_listed: Math.max(0, notable.length - maxNotable),
    files_changed: files.length,
    top_files: files.slice(0, 15).map((f) => ({ file: f.filename, status: f.status, changes: f.changes })),
    ...(commits.length < total ? { hint: `GitHub returned ${commits.length} of ${total} commits. Read the CHANGELOG or release notes for the rest.` } : {}),
  };
}

/**
 * A changelog or migration file that release notes link to, inside the same repo.
 *
 * :param body: Release notes in Markdown.
 * :param repo: owner/name.
 * :return: {path, ref} or null.
 */
export function linkedChangelog(body, repo) {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`github\\.com/${escaped}/blob/([^/\\s)]+)/([^\\s)#?]+\\.md)`, "gi");
  for (const m of String(body || "").matchAll(re)) {
    if (/change|history|release|migrat|upgrad/i.test(m[2])) return { ref: decodeURIComponent(m[1]), path: decodeURIComponent(m[2]) };
  }
  return null;
}

const RISKY_HEADING = /break|remov|deprecat|migrat|incompatib/i;

/**
 * The PR numbers that release notes list under a risky heading ("Breaking changes",
 * "Removed", "Deprecated", "Migration"), for repos that do not mark commits with "!".
 *
 * :param body: Release notes in Markdown.
 * :return: {headings: [...], prs: [...]}.
 */
export function riskyInNotes(body) {
  const headings = [];
  const prs = new Set();
  let risky = false;
  for (const line of String(body || "").split("\n")) {
    const h = /^\s*(#{1,6}\s+|\*\*)(.+?)(\*\*)?:?\s*$/.exec(line);
    if (h && (line.trim().startsWith("#") || /^\s*\*\*[^*]+\*\*:?\s*$/.test(line))) {
      risky = RISKY_HEADING.test(h[2]);
      if (risky) headings.push(h[2].replace(/[*:]/g, "").trim());
      continue;
    }
    if (risky) {
      for (const m of line.matchAll(/#(\d{1,6})\b|\/pull\/(\d+)/g)) prs.add(Number(m[1] || m[2]));
    }
  }
  return { headings, prs: [...prs] };
}

/**
 * The tool definitions the model sees (OpenAI function format).
 */
export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_releases",
      description: "List the most recent releases of a GitHub repo: tag, name and date. Use it to find the exact tag names for the two versions.",
      parameters: {
        type: "object",
        properties: { repo: { type: "string", description: "owner/name, for example expressjs/express" } },
        required: ["repo"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compare_versions",
      description: "Compare two tags of a repo: every commit marked breaking, commit counts by type, the notable commits with the PR numbers they name, and the most-changed files.",
      parameters: {
        type: "object",
        properties: {
          repo: { type: "string", description: "owner/name" },
          base: { type: "string", description: "the older tag, exactly as list_releases shows it" },
          head: { type: "string", description: "the newer tag, exactly as list_releases shows it" },
        },
        required: ["repo", "base", "head"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_release_notes",
      description: "Read the release notes that the maintainers wrote for one tag.",
      parameters: {
        type: "object",
        properties: { repo: { type: "string" }, tag: { type: "string" } },
        required: ["repo", "tag"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_pull_request",
      description: "Read one pull request: title, labels, merge date and description. Use it for PRs that look like breaking changes.",
      parameters: {
        type: "object",
        properties: { repo: { type: "string" }, number: { type: "integer" } },
        required: ["repo", "number"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file from the repo at a tag, for example CHANGELOG.md, HISTORY.md or a migration guide.",
      parameters: {
        type: "object",
        properties: { repo: { type: "string" }, path: { type: "string" }, ref: { type: "string", description: "a tag or branch" } },
        required: ["repo", "path"],
      },
    },
  },
];

/** A hint for short release notes: the linked changelog if there is one. */
function hintFor(body, repo) {
  if (body.length >= 400) return {};
  const linked = linkedChangelog(body, repo);
  if (linked) return { hint: `These notes link to ${linked.path}. Use read_file with path "${linked.path}" and ref "${linked.ref}".` };
  return { hint: "These release notes are short. A CHANGELOG file may have the details." };
}

/**
 * Make the tool functions over a GitHub client.
 *
 * :param gh: A githubClient.
 * :return: {name: async (args) -> {result, meta}}.
 */
export function makeTools(gh, { compareMode = "summary", tagFix = true } = {}) {
  return {
    async list_releases({ repo }) {
      const r = repoPath(repo);
      const { data, meta } = await gh.get(`/repos/${r}/releases?per_page=30`);
      const result = data.map((x) => ({ tag: x.tag_name, name: x.name, date: (x.published_at || "").slice(0, 10), prerelease: x.prerelease }));
      return { result, meta };
    },

    async compare_versions({ repo, base, head }) {
      const r = repoPath(repo);
      if (!base || !head) throw toolError("compare_versions needs base and head tags.", "bad_arguments");
      const { data, meta, tagFixes } = await withTags(gh, r, [base, head], (b, h) => gh.get(`/repos/${r}/compare/${enc(b)}...${enc(h)}`), tagFix);
      if (compareMode === "summary") return { result: summarizeCompare(data), meta: { ...meta, tagFixes } };
      // "raw": every commit and file as GitHub returns them (the first version; kept to compare).
      const commits = (data.commits || []).map((c) => {
        const line = String(c.commit?.message || "").split("\n")[0];
        return { sha: c.sha.slice(0, 7), message: line, prs: prNumbersIn(c.commit?.message) };
      });
      const files = (data.files || []).map((f) => ({ file: f.filename, status: f.status, changes: f.changes }));
      return {
        result: { total_commits: data.total_commits, commits, files_changed: files.length, files },
        meta: { ...meta, tagFixes },
      };
    },

    async get_release_notes({ repo, tag }) {
      const r = repoPath(repo);
      const { data, meta, tagFixes } = await withTags(gh, r, [tag], (t) => gh.get(`/repos/${r}/releases/tags/${enc(t)}`), tagFix);
      const body = data.body || "";
      const risky = riskyInNotes(body);
      const result = {
        tag: data.tag_name,
        name: data.name,
        date: (data.published_at || "").slice(0, 10),
        ...(risky.prs.length ? { risky_sections: risky.headings, breaking_prs: risky.prs } : {}),
        body,
        ...hintFor(body, r),
      };
      return { result, meta: { ...meta, tagFixes } };
    },

    async get_pull_request({ repo, number }) {
      const r = repoPath(repo);
      const n = Number(number);
      if (!Number.isInteger(n) || n <= 0) throw toolError(`"${number}" is not a PR number.`, "bad_arguments");
      const { data, meta } = await gh.get(`/repos/${r}/pulls/${n}`);
      return {
        result: {
          number: data.number,
          title: data.title,
          labels: (data.labels || []).map((l) => l.name),
          merged_at: data.merged_at,
          url: data.html_url,
          body: data.body || "",
        },
        meta,
      };
    },

    async read_file({ repo, path, ref }) {
      const r = repoPath(repo);
      const clean = String(path || "").replace(/^\/+/, "");
      if (!clean || clean.includes("..")) throw toolError(`"${path}" is not a file path.`, "bad_arguments");
      const query = ref ? `?ref=${enc(ref)}` : "";
      const { data, meta } = await gh.get(`/repos/${r}/contents/${clean.split("/").map(enc).join("/")}${query}`);
      if (Array.isArray(data) || data.type !== "file") throw toolError(`${clean} is not a file.`, "not_a_file");
      const text = Buffer.from(data.content || "", "base64").toString("utf8");
      return { result: { path: clean, ref: ref || null, size: text.length, text }, meta };
    },
  };
}
