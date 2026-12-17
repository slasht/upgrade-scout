# Upgrade Scout

An AI agent that answers one question: **what could break if I upgrade this dependency?**

Give it a public GitHub repo and two versions. It reads the releases, the compare view between the two tags, the release notes and the pull requests that look risky, and writes a short note with the PRs it used as sources.

```text
$ node bin/upgrade-scout.js vitejs/vite 5.4.0 6.0.0 --trace
## Upgrade vitejs/vite 5.4.0 -> 6.0.0
**Risk:** high, due to multiple breaking changes.
### What could break
- feat(json)!: add `json.stringify: 'auto'` and make that the default (#18303)
- feat(css)!: change default sass api to modern/modern-compiler (#17937)
...
done in 24.6s: 5 model calls, 4 tool calls, 17954 input + 572 output tokens, list price $0.0065 (paid: $0, free allocation), 17 PRs cited (0 not found in tool results)
```

Every run is traced with [Sentry Agent Tracing](https://docs.sentry.io/product/agents/): one span for the agent, one for each model call (model, tokens, cost) and one for each tool call (arguments, result size, GitHub quota left), plus a span for each decision the agent's guards make.

## Run it

Node 20 or later.

```bash
npm install
node bin/upgrade-scout.js expressjs/express 4.21.2 5.0.0 --trace
npm test
```

Options: `--trace` prints the span tree, `--model <id>`, `--max-steps <n>`, `--max-input-tokens <n>` (token budget), `--max-tool-chars <n>`, `--compare raw` (the first version of the compare tool), `--no-tag-fix` (no retry of `5.0.0` as `v5.0.0`), `--no-revise` (keep the first draft of the note), `--save <file>`. The `--compare raw`, `--no-tag-fix` and `--no-revise` flags keep the first behaviours, so each before and after can be traced side by side.

Environment variables, all optional:

| Variable | What it does |
| --- | --- |
| `SENTRY_DSN` | Send the spans to your Sentry project. Without it nothing is sent and the agent works the same. |
| `GITHUB_TOKEN` | Raise GitHub's quota from 60 to 5,000 requests an hour. Public data only; never printed or traced. |
| `UPGRADE_SCOUT_MODEL_URL` | Use another copy of the model Worker. |

## How it works

- `src/agent.js`: the tool loop. Guards: a token budget, a last step with no tools, a stop on GitHub's rate limit, and no repeat of a call already made. Checks on the note: PRs cited, PRs cited that no tool returned, risky PRs seen, cited, and explained under "What could break". When that section leaves out risky PRs, the note goes back to the model once (`revise_note`). When the model is not available, the agent writes a plain note from the tool results (`fallback_note`).
- `src/tools.js`: five tools over GitHub's public REST API: `list_releases`, `compare_versions`, `get_release_notes`, `get_pull_request`, `read_file`.
- `src/tracing.js`: one `withSpan` helper that writes each span to Sentry (when on) and to a local recorder (for `--trace` and the tests).
- `worker/`: a small Cloudflare Worker in front of Workers AI (Llama 3.3 70B by default). It returns tool calls and the model's real token counts, and caps its own use at 5,000 neurons a day, inside Cloudflare's free daily allocation. Deploy your own with `cd worker && npx wrangler deploy`.

## Span reference

| Span op | Name | Main attributes |
| --- | --- | --- |
| `upgrade_scout.run` | `scout <repo> <from> -> <to>` | settings of the run |
| `gen_ai.invoke_agent` | `invoke_agent upgrade_scout` | token totals, model and tool calls, `upgrade_scout.stopped`, `cited_prs`, `unsupported_prs`, `breaking_prs_seen`, `breaking_prs_cited` |
| `gen_ai.chat` | `chat <model>` | `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.cost.*` (Workers AI list price), finish reason, tools offered |
| `gen_ai.execute_tool` | `execute_tool <tool>` | `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, `upgrade_scout.result_chars`, `result_clipped`, `tag_fixes`, `github.ratelimit.remaining`, `error.type` |
| `upgrade_scout.budget` | `<decision>: <reason>` | `skip_tool`, `force_final`, `revise_note` or `fallback_note`, because of `duplicate_call`, `rate_limited`, `token_budget`, `last_step`, `uncited_breaking` or the model error |

`docs/dev-log.md` has the span trees of the first real runs and the problems they showed.

## Limits

- The breaking-change checks rely on `!` in commit titles (Conventional Commits) or on release-note headings such as "Breaking" or "Removed". A repo that uses neither gets a weaker note.
- GitHub's compare view returns at most 250 commits. The tool says so when the range is bigger.
- The note is a starting point for a human review, not a guarantee.

## How this was built

The project owner chose the idea, set the rules and reviewed the work. The code, tests and docs were written by an AI coding agent (Claude) under the owner's direction. Development started on 16 Dec 2026.

## License

MIT
