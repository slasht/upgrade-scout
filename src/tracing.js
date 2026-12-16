// Tracing for Upgrade Scout.
//
// Every span goes two ways at once:
//   1. to Sentry, through @sentry/node's startSpan, when SENTRY_DSN is set;
//   2. to a small local recorder, so `--trace` can print the same span tree in the terminal and
//      the tests can check it. This works with no DSN and no network.
//
// Span tree for one run (Sentry's AI agent span conventions):
//   upgrade_scout.run                         the whole CLI run (a transaction)
//     gen_ai.invoke_agent  invoke_agent upgrade_scout
//       gen_ai.chat        chat <model>       each model call: model, tokens, cost, finish reason
//       gen_ai.execute_tool execute_tool <t>  each tool call: arguments, result size, GitHub quota
//         http.client                         the GitHub request (Sentry adds these by itself)
//       upgrade_scout.budget                  a step the agent's budget stopped or changed
//       gen_ai.chat        chat <model>       the final note

import { AsyncLocalStorage } from "node:async_hooks";
import * as Sentry from "@sentry/node";

let sentryOn = false;
const store = new AsyncLocalStorage();

/**
 * The SENTRY_DSN value if it is shaped like a DSN, else "".
 *
 * :param env: process.env or a test object.
 * :return: The DSN or "".
 */
export function dsnFrom(env = process.env) {
  const value = String(env.SENTRY_DSN || "").trim();
  if (/^https:\/\/[A-Za-z0-9]+@[A-Za-z0-9.-]+(?::\d+)?\/\d+$/.test(value)) return value;
  // Plain http only for a local test receiver (see test/sentry-envelope.test.js).
  if (/^http:\/\/[A-Za-z0-9]+@127\.0\.0\.1:\d+\/\d+$/.test(value)) return value;
  return "";
}

/**
 * Start Sentry if there is a DSN. Without one, nothing is sent and nothing is loaded.
 *
 * :param env: process.env or a test object.
 * :return: true when Sentry is on.
 */
export function initTracing(env = process.env) {
  const dsn = dsnFrom(env);
  if (!dsn) return false;
  Sentry.init({
    dsn,
    tracesSampleRate: 1.0,
    sendDefaultPii: false,
    release: `upgrade-scout@${env.npm_package_version || "0.1.0"}`,
    environment: env.SENTRY_ENVIRONMENT || "development",
  });
  sentryOn = true;
  return true;
}

/** True when spans go to Sentry. */
export function tracingOn() {
  return sentryOn;
}

/** Send what is queued, before a CLI exits. */
export async function flushTracing() {
  if (sentryOn) await Sentry.flush(10000);
}

/**
 * Group this run's spans in Sentry's Conversations view.
 *
 * :param id: A conversation id, or null to clear.
 */
export function setConversation(id) {
  if (sentryOn) Sentry.setConversationId(id);
}

/** One recorded span, as the local tree keeps it. */
class LocalSpan {
  constructor(op, name, attributes, parent) {
    this.op = op;
    this.name = name;
    this.attributes = { ...attributes };
    this.parent = parent;
    this.children = [];
    this.start = performance.now();
    this.end = null;
    this.status = "ok";
    this.error = null;
    if (parent) parent.children.push(this);
  }

  get durationMs() {
    return this.end == null ? null : Math.round(this.end - this.start);
  }
}

/**
 * A recorder for the local span tree. One per run.
 */
export class Recorder {
  constructor() {
    this.roots = [];
  }

  /** Every span, depth first. */
  all() {
    const out = [];
    const walk = (s) => { out.push(s); s.children.forEach(walk); };
    this.roots.forEach(walk);
    return out;
  }

  /** Spans with this op. */
  byOp(op) {
    return this.all().filter((s) => s.op === op);
  }
}

/** Drop null and undefined; turn objects into JSON text; clip long text. */
export function cleanAttributes(attributes, maxText = 6000) {
  const out = {};
  for (const [key, value] of Object.entries(attributes || {})) {
    if (value == null) continue;
    let v = value;
    if (typeof v === "object") v = JSON.stringify(v);
    if (typeof v === "string" && v.length > maxText) v = `${v.slice(0, maxText)}... [${v.length - maxText} more chars]`;
    out[key] = v;
  }
  return out;
}

/** A thin handle that writes to both the Sentry span and the local one. */
class SpanHandle {
  constructor(local, sentrySpan) {
    this.local = local;
    this.sentry = sentrySpan;
  }

  set(attributes) {
    const clean = cleanAttributes(attributes);
    Object.assign(this.local.attributes, clean);
    if (this.sentry) this.sentry.setAttributes(clean);
    return this;
  }

  fail(errorType, message = errorType) {
    this.local.status = "error";
    this.local.error = errorType;
    this.local.attributes["error.type"] = errorType;
    if (this.sentry) {
      this.sentry.setStatus({ code: 2, message: String(message).slice(0, 200) });
      this.sentry.setAttribute("error.type", errorType);
    }
    return this;
  }

  rename(name) {
    this.local.name = name;
    if (this.sentry) Sentry.updateSpanName(this.sentry, name);
    return this;
  }
}

/**
 * Run fn inside a span that goes to Sentry (when on) and to the recorder.
 *
 * :param recorder: The run's Recorder, or null.
 * :param options: {op, name, attributes}.
 * :param fn: async (span: SpanHandle) => result.
 * :return: fn's result. A thrown error marks the span failed and is re-thrown.
 */
export async function withSpan(recorder, { op, name, attributes = {} }, fn) {
  const parent = store.getStore() || null;
  const local = new LocalSpan(op, name, cleanAttributes(attributes), parent);
  if (!parent && recorder) recorder.roots.push(local);
  const body = async (sentrySpan) => {
    const handle = new SpanHandle(local, sentrySpan || null);
    try {
      return await store.run(local, () => fn(handle));
    } catch (error) {
      if (local.status !== "error") handle.fail(error?.errorType || error?.name || "Error", error?.message);
      throw error;
    } finally {
      local.end = performance.now();
    }
  };
  if (!sentryOn) return body(null);
  return Sentry.startSpan({ op, name, attributes: cleanAttributes(attributes), forceTransaction: !parent }, body);
}

/**
 * The span tree as indented text, for `--trace`.
 *
 * :param recorder: A Recorder.
 * :return: Text.
 */
export function formatTree(recorder) {
  const lines = [];
  const pick = (a) => {
    const keys = [
      "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.response.finish_reasons",
      "gen_ai.tool.call.arguments", "upgrade_scout.result_chars", "github.ratelimit.remaining",
      "upgrade_scout.tag_fixes", "upgrade_scout.result_clipped", "upgrade_scout.cited_prs", "upgrade_scout.unsupported_prs", "upgrade_scout.breaking_prs_seen", "upgrade_scout.breaking_prs_cited",
      "upgrade_scout.decision", "upgrade_scout.reason", "error.type",
    ];
    return keys.filter((k) => a[k] != null).map((k) => `${k.split(".").slice(-1)[0]}=${String(a[k]).slice(0, 80)}`).join(" ");
  };
  const walk = (s, depth) => {
    const mark = s.status === "error" ? " [ERROR]" : "";
    lines.push(`${"  ".repeat(depth)}${s.op}  ${s.name}  ${s.durationMs ?? "?"}ms${mark}  ${pick(s.attributes)}`.trimEnd());
    s.children.forEach((c) => walk(c, depth + 1));
  };
  recorder.roots.forEach((r) => walk(r, 0));
  return lines.join("\n");
}
