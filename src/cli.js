// The CLI's logic, apart from process I/O, so the tests can run it.

import { runAgent } from "./agent.js";
import { githubClient } from "./github.js";
import { modelClient, DEFAULT_MODEL, DEFAULT_MODEL_URL } from "./model.js";
import { makeTools } from "./tools.js";
import { Recorder, setConversation, withSpan } from "./tracing.js";

const USAGE = "Usage: upgrade-scout <owner/repo> <from-version> <to-version> [--trace] [--model id] [--max-steps n] [--max-tool-chars n] [--max-input-tokens n] [--compare summary|raw] [--no-tag-fix] [--no-revise] [--save file]";

/**
 * Parse the CLI arguments.
 *
 * :param argv: process.argv.slice(2).
 * :return: The options, or {error}.
 */
export function parseArgs(argv) {
  const positional = [];
  const options = { trace: false, model: DEFAULT_MODEL, maxSteps: 10, maxToolChars: 20000, maxInputTokens: 40000, save: "", compare: "summary", tagFix: true, revise: true };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--trace") options.trace = true;
    else if (a === "--model") options.model = next();
    else if (a === "--max-steps") options.maxSteps = Number(next());
    else if (a === "--max-tool-chars") options.maxToolChars = Number(next());
    else if (a === "--max-input-tokens") options.maxInputTokens = Number(next());
    else if (a === "--save") options.save = next();
    else if (a === "--compare") options.compare = next();
    else if (a === "--no-tag-fix") options.tagFix = false;
    else if (a === "--no-revise") options.revise = false;
    else if (a === "-h" || a === "--help") return { error: USAGE };
    else if (a.startsWith("--")) return { error: `Unknown option ${a}\n${USAGE}` };
    else positional.push(a);
  }
  if (positional.length !== 3) return { error: USAGE };
  if (!["summary", "raw"].includes(options.compare)) return { error: "--compare must be summary or raw." };
  [options.repo, options.from, options.to] = positional;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo)) return { error: `"${options.repo}" is not owner/name.` };
  for (const key of ["maxSteps", "maxToolChars", "maxInputTokens"]) {
    if (!Number.isInteger(options[key]) || options[key] < 0) return { error: `--${key} must be a whole number.` };
  }
  return options;
}

/**
 * Run one scout: the run span, the agent, and a summary line.
 *
 * :param options: parseArgs output.
 * :param deps: {env, conversationId, fetchImpl, model, tools}.
 * :return: {ok, note, summary, recorder, result}.
 */
export async function runScout(options, deps = {}) {
  const env = deps.env || {};
  const recorder = new Recorder();
  const gh = githubClient({ token: env.GITHUB_TOKEN || "", fetchImpl: deps.fetchImpl || fetch });
  const tools = deps.tools || makeTools(gh, { compareMode: options.compare, tagFix: options.tagFix });
  const model = deps.model || modelClient({ url: env.UPGRADE_SCOUT_MODEL_URL || DEFAULT_MODEL_URL, model: options.model, fetchImpl: deps.fetchImpl || fetch });
  if (deps.conversationId) setConversation(deps.conversationId);
  const started = Date.now();
  let result = null;
  let failure = null;
  await withSpan(recorder, {
    op: "upgrade_scout.run",
    name: `scout ${options.repo} ${options.from} -> ${options.to}`,
    attributes: {
      "upgrade_scout.repo": options.repo,
      "upgrade_scout.from": options.from,
      "upgrade_scout.to": options.to,
      "upgrade_scout.github_auth": gh.authenticated,
      "upgrade_scout.max_steps": options.maxSteps,
      "upgrade_scout.max_tool_chars": options.maxToolChars,
      "upgrade_scout.compare_mode": options.compare,
      "upgrade_scout.tag_fix": options.tagFix,
      "upgrade_scout.revise": options.revise,
      "upgrade_scout.max_input_tokens": options.maxInputTokens,
    },
  }, async (span) => {
    try {
      result = await runAgent({ repo: options.repo, from: options.from, to: options.to }, {
        model, tools, recorder, maxSteps: options.maxSteps, maxToolChars: options.maxToolChars, maxInputTokens: options.maxInputTokens, revise: options.revise,
      });
      span.set({ "upgrade_scout.stopped": result.stopped });
    } catch (error) {
      failure = error;
      span.fail(error.errorType || "error", error.message);
    }
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (failure) {
    return { ok: false, note: "", summary: `Failed after ${secs}s: ${failure.message}`, recorder, result: { error: failure.message } };
  }
  const u = result.usage;
  const summary = `${result.stopped} in ${secs}s: ${result.modelCalls} model calls, ${result.toolCalls} tool calls, `
    + `${u.input_tokens} input + ${u.output_tokens} output tokens, list price $${u.cost.toFixed(4)} (paid: $0, free allocation), `
    + `${result.citedPrs.length} PRs cited (${result.unsupportedPrs.length} not found in tool results)`;
  return { ok: result.stopped.startsWith("done") || result.stopped.startsWith("fallback"), note: result.note, summary, recorder, result: { note: result.note, stopped: result.stopped, usage: u, modelCalls: result.modelCalls, toolCalls: result.toolCalls, citedPrs: result.citedPrs, unsupportedPrs: result.unsupportedPrs } };
}
