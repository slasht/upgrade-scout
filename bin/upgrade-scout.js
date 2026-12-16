#!/usr/bin/env node
// Upgrade Scout CLI.
//
//   upgrade-scout <owner/repo> <from-version> <to-version> [options]
//
// Options:
//   --trace               print the span tree after the note
//   --model <id>          a Workers AI model our Worker allows
//   --max-steps <n>       model calls before the agent must stop (default 10)
//   --max-tool-chars <n>  clip each tool result to n characters (0 = no clip)
//   --max-input-tokens <n> token budget: past it, the agent must write the note (0 = none)
//   --compare raw         send the whole compare view (the first version) instead of a summary
//   --no-tag-fix          do not retry "5.0.0" as "v5.0.0" (the first version; kept to compare)
//   --save <file>         write the note, totals and span tree as JSON
//
// Environment (all optional): SENTRY_DSN, GITHUB_TOKEN, UPGRADE_SCOUT_MODEL_URL.

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { runScout, parseArgs } from "../src/cli.js";
import { initTracing, flushTracing, formatTree } from "../src/tracing.js";

const options = parseArgs(process.argv.slice(2));
if (options.error) {
  console.error(options.error);
  process.exit(2);
}
const sentry = initTracing(process.env);
console.error(sentry ? "Sentry tracing: on" : "Sentry tracing: off (no SENTRY_DSN)");

const out = await runScout(options, { env: process.env, conversationId: randomUUID() });
console.log(out.note || "(no note)");
console.error(`\n${out.summary}`);
if (options.trace) console.error(`\n${formatTree(out.recorder)}`);
if (options.save) {
  writeFileSync(options.save, JSON.stringify({ ...out.result, tree: formatTree(out.recorder) }, null, 2));
}
await flushTracing();
process.exit(out.ok ? 0 : 1);
