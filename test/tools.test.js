import test from "node:test";
import assert from "node:assert/strict";
import { githubClient } from "../src/github.js";
import { commitKind, makeTools, otherSpelling, prNumbersIn, resolveTag, riskyInNotes, summarizeCompare, linkedChangelog } from "../src/tools.js";
import { compareBody, fakeGitHub, reply } from "./helpers.js";

test("prNumbersIn finds squash and merge PR numbers", () => {
  assert.deepEqual(prNumbersIn("feat: x (#123)"), [123]);
  assert.deepEqual(prNumbersIn("Merge pull request #45 from a/b"), [45]);
  assert.deepEqual(prNumbersIn("fix: no number"), []);
});

test("commitKind reads Conventional Commits and breaking marks", () => {
  assert.deepEqual(commitKind("feat(css)!: change default (#1)"), { type: "feat", scope: "css", breaking: true });
  assert.deepEqual(commitKind("fix: small"), { type: "fix", scope: null, breaking: false });
  assert.equal(commitKind("refactor: x\n\nBREAKING CHANGE: removed y").breaking, true);
  assert.equal(commitKind("Update README").type, "other");
});

test("summarizeCompare lists every breaking commit and counts the quiet ones", () => {
  const messages = [
    "docs: typo (#1)", "feat!: drop node 16 (#2)", "fix: a (#3)", "test: more (#4)", "chore(deps)!: bump x (#5)",
  ];
  const s = summarizeCompare(compareBody(messages, 9, [{ filename: "a.js", status: "modified", changes: 3 }, { filename: "b.js", status: "added", changes: 30 }]));
  assert.deepEqual(s.breaking_prs, [2, 5]);
  assert.equal(s.breaking.length, 2);
  assert.deepEqual(s.notable.map((c) => c.prs[0]), [3], "docs and tests are not listed");
  assert.equal(s.by_type.docs, 1);
  assert.equal(s.partial, true);
  assert.match(s.hint, /5 of 9/);
  assert.equal(s.top_files[0].file, "b.js", "most-changed file first");
});

test("otherSpelling flips a leading v", () => {
  assert.equal(otherSpelling("5.0.0"), "v5.0.0");
  assert.equal(otherSpelling("v5.0.0"), "5.0.0");
  assert.equal(otherSpelling("next"), null);
});

test("resolveTag uses the other spelling when the asked one is missing", async () => {
  const gh = githubClient({ fetchImpl: fakeGitHub({ "/repos/a/b/git/ref/tags/v5.0.0": {} }) });
  assert.deepEqual(await resolveTag(gh, "a/b", "5.0.0"), { tag: "v5.0.0", fixed: true });
});

test("compare_versions recovers from 5.0.0 vs v5.0.0 and reports the fix", async () => {
  const fetchImpl = fakeGitHub({
    "/repos/a/b/git/ref/tags/4.0.0": {},
    "/repos/a/b/git/ref/tags/v5.0.0": {},
    "/repos/a/b/compare/4.0.0...v5.0.0": compareBody(["feat!: big (#9)"]),
  });
  const tools = makeTools(githubClient({ fetchImpl }));
  const { result, meta } = await tools.compare_versions({ repo: "a/b", base: "4.0.0", head: "5.0.0" });
  assert.deepEqual(result.breaking_prs, [9]);
  assert.deepEqual(meta.tagFixes, ["5.0.0 -> v5.0.0"]);
});

test("compare_versions raw mode returns every commit", async () => {
  const fetchImpl = fakeGitHub({ "/repos/a/b/compare/1...2": compareBody(["docs: a (#1)", "fix: b (#2)"]) });
  const { result } = await makeTools(githubClient({ fetchImpl }), { compareMode: "raw" }).compare_versions({ repo: "a/b", base: "1", head: "2" });
  assert.equal(result.commits.length, 2);
});

test("tools refuse bad arguments before any request", async () => {
  const fetchImpl = fakeGitHub({});
  const tools = makeTools(githubClient({ fetchImpl }));
  await assert.rejects(tools.list_releases({ repo: "not a repo" }), (e) => e.errorType === "bad_arguments");
  await assert.rejects(tools.get_pull_request({ repo: "a/b", number: "x" }), (e) => e.errorType === "bad_arguments");
  await assert.rejects(tools.read_file({ repo: "a/b", path: "../x" }), (e) => e.errorType === "bad_arguments");
  assert.equal(fetchImpl.calls.length, 0);
});

test("read_file decodes base64 content", async () => {
  const fetchImpl = fakeGitHub({ "/repos/a/b/contents/CHANGELOG.md?ref=v2": { type: "file", content: Buffer.from("# 2.0\n- x").toString("base64") } });
  const { result } = await makeTools(githubClient({ fetchImpl })).read_file({ repo: "a/b", path: "CHANGELOG.md", ref: "v2" });
  assert.equal(result.text, "# 2.0\n- x");
});

test("the GitHub client turns a 403 with no quota left into rate_limited", async () => {
  const fetchImpl = async () => reply(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" });
  const gh = githubClient({ fetchImpl });
  await assert.rejects(gh.get("/x"), (e) => e.errorType === "rate_limited" && e.meta.rateRemaining === 0);
});

test("the GitHub client sends a token only when given one", async () => {
  let seen = null;
  const fetchImpl = async (url, init) => { seen = init.headers; return reply(200, {}); };
  await githubClient({ fetchImpl }).get("/x");
  assert.equal(seen.Authorization, undefined);
  await githubClient({ fetchImpl, token: "t" }).get("/x");
  assert.equal(seen.Authorization, "Bearer t");
});

test("riskyInNotes takes PRs from Removed and Breaking sections only", () => {
  const body = "### Added\n- new thing (#1)\n### Removed\n- old webpack build (#2)\n- https://github.com/a/b/pull/3\n### Fixed\n- bug (#4)\n**Breaking changes:**\n- drop x (#5)";
  assert.deepEqual(riskyInNotes(body), { headings: ["Removed", "Breaking changes"], prs: [2, 3, 5] });
  assert.deepEqual(riskyInNotes("no headings #9"), { headings: [], prs: [] });
});

test("get_release_notes adds breaking_prs and a hint for short notes", async () => {
  const fetchImpl = fakeGitHub({
    "/repos/a/b/releases/tags/v2": { tag_name: "v2", body: "### Removed\n- y (#5)" },
  });
  const { result } = await makeTools(githubClient({ fetchImpl })).get_release_notes({ repo: "a/b", tag: "v2" });
  assert.deepEqual(result.breaking_prs, [5]);
  assert.match(result.hint, /CHANGELOG/);
});

test("with tagFix off, a wrong tag spelling fails as not_found (the first version)", async () => {
  const fetchImpl = fakeGitHub({ "/repos/a/b/git/ref/tags/v5.0.0": {}, "/repos/a/b/compare/4.0.0...v5.0.0": compareBody([]) });
  const tools = makeTools(githubClient({ fetchImpl }), { tagFix: false });
  await assert.rejects(tools.compare_versions({ repo: "a/b", base: "4.0.0", head: "5.0.0" }), (e) => e.errorType === "not_found");
  assert.equal(fetchImpl.calls.length, 1);
});

test("linkedChangelog finds the changelog the release notes link to", () => {
  const body = "Please refer to [CHANGELOG.md](https://github.com/vitejs/vite/blob/v6.0.0/packages/vite/CHANGELOG.md) for details.";
  assert.deepEqual(linkedChangelog(body, "vitejs/vite"), { ref: "v6.0.0", path: "packages/vite/CHANGELOG.md" });
  assert.equal(linkedChangelog("see https://github.com/other/repo/blob/main/CHANGELOG.md", "vitejs/vite"), null);
  assert.equal(linkedChangelog("see https://github.com/vitejs/vite/blob/main/README.md", "vitejs/vite"), null);
});

test("short release notes that link a changelog get a hint with its path", async () => {
  const fetchImpl = fakeGitHub({
    "/repos/vitejs/vite/releases/tags/v6.0.0": { tag_name: "v6.0.0", body: "Please refer to [CHANGELOG.md](https://github.com/vitejs/vite/blob/v6.0.0/packages/vite/CHANGELOG.md) for details." },
  });
  const { result } = await makeTools(githubClient({ fetchImpl })).get_release_notes({ repo: "vitejs/vite", tag: "v6.0.0" });
  assert.match(result.hint, /path "packages\/vite\/CHANGELOG.md" and ref "v6.0.0"/);
});
