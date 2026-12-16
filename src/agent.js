// The Upgrade Scout agent: a tool loop over GitHub data, then a short upgrade note.

import { withSpan } from "./tracing.js";
import { TOOL_DEFINITIONS } from "./tools.js";
import { costOf } from "./model.js";

export const AGENT_NAME = "upgrade_scout";

export const SYSTEM_PROMPT = `You are Upgrade Scout. A developer wants to upgrade a dependency from one version to another and asks: what could break?

Use the tools to collect facts from GitHub. A good order: list_releases to find the exact tags, compare_versions to see the commits between them, get_release_notes for the newer version (and any big release in between), then get_pull_request for the few PRs that look like breaking changes. read_file is for a CHANGELOG or migration guide when the release notes are thin.

Rules:
- Only say what the tool results support. Cite pull requests as #123.
- Be short. When you have enough, stop calling tools and write the note.

The note, in Markdown:
## Upgrade <repo> <from> -> <to>
**Risk:** low, medium or high, in one line with the reason.
### What could break
- one bullet per breaking or risky change, with the PR or release it comes from
### Worth checking
- up to three things to test after the upgrade
### Sources
- the releases and PRs you used`;

/**
 * Turn a tool's result into the text the model reads.
 *
 * :param result: Any JSON value.
 * :param maxChars: Clip longer text to this length.
 * :return: {text, chars, clipped}.
 */
export function toolText(result, maxChars) {
  const full = JSON.stringify(result);
  if (!maxChars || full.length <= maxChars) return { text: full, chars: full.length, clipped: false };
  return { text: `${full.slice(0, maxChars)}... [clipped: ${full.length - maxChars} more chars]`, chars: full.length, clipped: true };
}

/** The PR numbers a note cites, like #1234. */
export function citedPrs(note) {
  return [...new Set([...String(note || "").matchAll(/#(\d{1,6})\b/g)].map((m) => Number(m[1])))];
}

/**
 * The PR numbers the tools actually returned: commit PR lists, PRs read, and #N in release
 * notes or files. A cited PR outside this set has no source in the run.
 *
 * :param messages: The conversation, with tool messages.
 * :return: A Set of numbers.
 */
export function breakingSeen(messages) {
  const seen = new Set();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    for (const x of String(m.content || "").matchAll(/"breaking_prs":\[([\d,]*)\]/g)) x[1].split(",").filter(Boolean).forEach((n) => seen.add(Number(n)));
  }
  return seen;
}

export function prsSeen(messages) {
  const seen = new Set();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    const text = String(m.content || "");
    for (const x of text.matchAll(/#(\d{1,6})\b/g)) seen.add(Number(x[1]));
    for (const x of text.matchAll(/"prs":\[([\d,]*)\]/g)) x[1].split(",").filter(Boolean).forEach((n) => seen.add(Number(n)));
    for (const x of text.matchAll(/"number":(\d+)/g)) seen.add(Number(x[1]));
    for (const x of text.matchAll(/\/pull\/(\d+)/g)) seen.add(Number(x[1]));
  }
  return seen;
}

/**
 * Run the agent once.
 *
 * :param input: {repo, from, to}.
 * :param deps: {model, tools, recorder, maxSteps, maxToolChars, maxTokens}.
 * :return: {note, steps, usage, toolCalls, modelCalls, stopped}.
 */
export async function runAgent(input, deps) {
  const { model, tools, recorder = null, maxSteps = 10, maxToolChars = 20000, maxTokens = 1024 } = deps;
  const { repo, from, to } = input;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Repo: ${repo}\nFrom version: ${from}\nTo version: ${to}\nWhat could break if I upgrade?` },
  ];
  const totals = { input_tokens: 0, output_tokens: 0, cost: 0 };
  let toolCalls = 0;
  let modelCalls = 0;

  return withSpan(recorder, {
    op: "gen_ai.invoke_agent",
    name: `invoke_agent ${AGENT_NAME}`,
    attributes: {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": AGENT_NAME,
      "gen_ai.request.model": model.model,
      "gen_ai.system_instructions": SYSTEM_PROMPT,
      "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: messages[1].content }] }],
      "upgrade_scout.repo": repo,
      "upgrade_scout.from": from,
      "upgrade_scout.to": to,
    },
  }, async (agentSpan) => {
    let note = "";
    let stopped = "max_steps";
    for (let step = 1; step <= maxSteps; step += 1) {
      const reply = await chatSpan({ model, messages, maxTokens, recorder, step, totals });
      modelCalls += 1;
      if (!reply.tool_calls?.length) {
        note = reply.content;
        stopped = "done";
        break;
      }
      messages.push({
        role: "assistant",
        content: reply.content || "",
        tool_calls: reply.tool_calls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })),
      });
      for (const call of reply.tool_calls) {
        toolCalls += 1;
        const text = await toolSpan({ call, tools, recorder, maxToolChars });
        messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: text });
      }
    }
    const cited = citedPrs(note);
    const seen = prsSeen(messages);
    const unsupported = cited.filter((n) => !seen.has(n));
    const breaking = breakingSeen(messages);
    agentSpan.set({
      "upgrade_scout.cited_prs": cited.length,
      "upgrade_scout.unsupported_prs": unsupported.length,
      "upgrade_scout.breaking_prs_seen": breaking.size,
      "upgrade_scout.breaking_prs_cited": cited.filter((n) => breaking.has(n)).length,
      "upgrade_scout.unsupported_pr_list": unsupported.length ? unsupported.map((n) => `#${n}`).join(", ") : null,
      "gen_ai.usage.input_tokens": totals.input_tokens,
      "gen_ai.usage.output_tokens": totals.output_tokens,
      "gen_ai.usage.total_tokens": totals.input_tokens + totals.output_tokens,
      "upgrade_scout.model_calls": modelCalls,
      "upgrade_scout.tool_calls": toolCalls,
      "upgrade_scout.stopped": stopped,
      "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: note }] }],
    });
    if (stopped !== "done") agentSpan.fail("max_steps", "The agent ran out of steps before writing a note.");
    return { note, stopped, usage: totals, toolCalls, modelCalls, messages, citedPrs: cited, unsupportedPrs: unsupported };
  });
}

async function chatSpan({ model, messages, maxTokens, recorder, step, totals }) {
  return withSpan(recorder, {
    op: "gen_ai.chat",
    name: `chat ${model.model}`,
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": model.provider,
      "gen_ai.request.model": model.model,
      "gen_ai.agent.name": AGENT_NAME,
      "gen_ai.request.max_tokens": maxTokens,
      "gen_ai.tool.definitions": TOOL_DEFINITIONS.map((t) => ({ name: t.function.name, description: t.function.description })),
      "gen_ai.input.messages": messages.slice(-4).map(asPart),
      "upgrade_scout.step": step,
      "upgrade_scout.messages": messages.length,
    },
  }, async (span) => {
    const reply = await model.chat({ messages, tools: TOOL_DEFINITIONS, maxTokens });
    const usage = reply.usage || null;
    const cost = costOf(reply.model, usage);
    if (usage) {
      totals.input_tokens += usage.input_tokens;
      totals.output_tokens += usage.output_tokens;
    }
    if (cost) totals.cost += cost.total;
    span.set({
      "gen_ai.response.model": reply.model,
      "gen_ai.response.finish_reasons": [reply.finish_reason],
      "gen_ai.usage.input_tokens": usage?.input_tokens,
      "gen_ai.usage.output_tokens": usage?.output_tokens,
      "gen_ai.usage.total_tokens": usage?.total_tokens,
      "gen_ai.cost.input_tokens": cost?.input,
      "gen_ai.cost.output_tokens": cost?.output,
      "gen_ai.cost.total_tokens": cost?.total,
      "gen_ai.output.messages": [{
        role: "assistant",
        parts: [
          ...(reply.content ? [{ type: "text", content: reply.content }] : []),
          ...reply.tool_calls.map((tc) => ({ type: "tool_call", name: tc.name, arguments: tc.arguments })),
        ],
      }],
      "upgrade_scout.request_bytes": reply.requestBytes,
      "upgrade_scout.model_ms": reply.model_ms,
      "upgrade_scout.neurons": reply.neurons,
    });
    return reply;
  });
}

async function toolSpan({ call, tools, recorder, maxToolChars }) {
  return withSpan(recorder, {
    op: "gen_ai.execute_tool",
    name: `execute_tool ${call.name}`,
    attributes: {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.agent.name": AGENT_NAME,
      "gen_ai.tool.name": call.name,
      "gen_ai.tool.call.arguments": call.arguments,
    },
  }, async (span) => {
    const fn = tools[call.name];
    let args;
    try { args = JSON.parse(call.arguments || "{}"); } catch { args = null; }
    if (!fn || !args) {
      const why = !fn ? `There is no tool named ${call.name}.` : "The arguments are not valid JSON.";
      span.fail(!fn ? "unknown_tool" : "bad_arguments", why);
      return JSON.stringify({ error: why });
    }
    try {
      const { result, meta } = await fn(args);
      const out = toolText(result, maxToolChars);
      span.set({
        "gen_ai.tool.call.result": out.text,
        "upgrade_scout.result_chars": out.chars,
        "upgrade_scout.result_clipped": out.clipped,
        "github.status": meta?.status,
        "github.ratelimit.remaining": meta?.rateRemaining,
        "upgrade_scout.tag_fixes": meta?.tagFixes?.length ? meta.tagFixes.join(", ") : null,
      });
      return out.text;
    } catch (error) {
      span.set({ "github.status": error.meta?.status, "github.ratelimit.remaining": error.meta?.rateRemaining });
      span.fail(error.errorType || "tool_error", error.message);
      return JSON.stringify({ error: error.message });
    }
  });
}

function asPart(m) {
  if (m.role === "tool") return { role: "tool", parts: [{ type: "tool_call_response", id: m.tool_call_id, result: String(m.content).slice(0, 400) }] };
  return { role: m.role, parts: [{ type: "text", content: String(m.content || "").slice(0, 1000) }] };
}
