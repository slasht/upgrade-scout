# Development log: real runs and what their traces showed

These are the local span trees (`--trace`) of real runs on 16 Dec 2026, before a Sentry DSN existed. They are the same spans the CLI sends to Sentry when SENTRY_DSN is set. Model: Llama 3.3 70B on Workers AI. GitHub: no token (60 requests an hour).

## 01-express

First real run. compare_versions failed (not_found): the model passed 4.21.2 and 5.0.0 as typed; the repo tags v5.0.0. The run still ended "done" and the note cited 0 PRs.

Totals: 4 model calls, 3 tool calls, 10294 input + 443 output tokens, list price $0.0040, 0 PRs cited.

```text
upgrade_scout.run  scout expressjs/express 4.21.2 -> 5.0.0  19993ms
  gen_ai.invoke_agent  invoke_agent upgrade_scout  19993ms  input_tokens=10294 output_tokens=443
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1624ms  input_tokens=1014 output_tokens=27 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool list_releases  582ms  arguments={"repo": "expressjs/express"} result_chars=2227 remaining=58
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  2410ms  input_tokens=2055 output_tokens=40 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool compare_versions  822ms [ERROR]  arguments={"repo": "expressjs/express", "base": "4.21.2", "head": "5.0.0"} remaining=57 type=not_found
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1487ms  input_tokens=2132 output_tokens=32 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_release_notes  285ms  arguments={"repo": "expressjs/express", "tag": "v5.0.0"} result_chars=9218 remaining=56
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  12783ms  input_tokens=5093 output_tokens=344 finish_reasons=["stop"]
```

## 02-express

After commit 59040c9 (tag spelling fix). Same input: compare works (tag_fixes=5.0.0 -> v5.0.0), 10 PRs cited.

Totals: 4 model calls, 3 tool calls, 18858 input + 324 output tokens, list price $0.0063, 10 PRs cited.

```text
upgrade_scout.run  scout expressjs/express 4.21.2 -> 5.0.0  17568ms
  gen_ai.invoke_agent  invoke_agent upgrade_scout  17568ms  input_tokens=18858 output_tokens=324 cited_prs=10
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1442ms  input_tokens=1014 output_tokens=27 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool list_releases  278ms  arguments={"repo": "expressjs/express"} result_chars=2227 remaining=55 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1734ms  input_tokens=2055 output_tokens=40 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool compare_versions  1873ms  arguments={"repo": "expressjs/express", "base": "4.21.2", "head": "5.0.0"} result_chars=12905 remaining=50 tag_fixes=5.0.0 -> v5.0.0 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  2408ms  input_tokens=6414 output_tokens=26 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_release_notes  81ms  arguments={"repo": "expressjs/express", "tag": "v5.0.0"} result_chars=9218 remaining=49 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  9751ms  input_tokens=9375 output_tokens=231 finish_reasons=["stop"]
```

## 03-vite

compare_versions returned 52,850 chars and was clipped to 20,000 (result_clipped=true). Commits come oldest first, so the clip dropped most commits marked breaking. By hand: 1 of the 17 breaking-marked PRs that GitHub returned was cited.

Totals: 4 model calls, 3 tool calls, 21200 input + 477 output tokens, list price $0.0073, 8 PRs cited.

```text
upgrade_scout.run  scout vitejs/vite 5.4.0 -> 6.0.0  21865ms
  gen_ai.invoke_agent  invoke_agent upgrade_scout  21865ms  input_tokens=21200 output_tokens=477 cited_prs=8 unsupported_prs=0
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1950ms  input_tokens=1014 output_tokens=28 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool list_releases  603ms  arguments={"repo": "vitejs/vite"} result_chars=2393 remaining=48 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1757ms  input_tokens=2133 output_tokens=43 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool compare_versions  1557ms  arguments={"repo": "vitejs/vite", "base": "v5.4.0", "head": "v6.0.0"} result_chars=52850 remaining=47 result_clipped=true
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  3373ms  input_tokens=8973 output_tokens=33 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_release_notes  293ms  arguments={"repo": "vitejs/vite", "tag": "v6.0.0"} result_chars=176 remaining=46 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  12330ms  input_tokens=9080 output_tokens=373 finish_reasons=["stop"]
```

## 04-vite

After commit a447b0c (compare summary). Same input: 8,250 chars, no clip, breaking_prs_cited 17 of 17, input tokens 21,200 -> 17,954.

Totals: 5 model calls, 4 tool calls, 17954 input + 572 output tokens, list price $0.0065, 17 PRs cited.

```text
upgrade_scout.run  scout vitejs/vite 5.4.0 -> 6.0.0  24632ms
  gen_ai.invoke_agent  invoke_agent upgrade_scout  24632ms  input_tokens=17954 output_tokens=572 cited_prs=17 unsupported_prs=0 breaking_prs_seen=17 breaking_prs_cited=17
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1313ms  input_tokens=1020 output_tokens=28 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool list_releases  283ms  arguments={"repo": "vitejs/vite"} result_chars=2393 remaining=44 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  2281ms  input_tokens=2139 output_tokens=44 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool compare_versions  337ms  arguments={"repo": "vitejs/vite", "base": "v5.4.0", "head": "v6.0.0"} result_chars=8250 remaining=43 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  2233ms  input_tokens=4794 output_tokens=33 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_release_notes  74ms  arguments={"repo": "vitejs/vite", "tag": "v6.0.0"} result_chars=176 remaining=42 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  4415ms  input_tokens=4901 output_tokens=23 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_pull_request  559ms  arguments={"repo": "vitejs/vite", "number": 18243} result_chars=513 remaining=41 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  13137ms  input_tokens=5100 output_tokens=444 finish_reasons=["stop"]
```

## 05-axios

axios does not mark commits with "!": breaking_prs_seen=0, so the check was blind for this repo.

Totals: 4 model calls, 3 tool calls, 14542 input + 407 output tokens, list price $0.0052, 36 PRs cited.

```text
upgrade_scout.run  scout axios/axios 0.27.2 -> 1.0.0  21989ms
  gen_ai.invoke_agent  invoke_agent upgrade_scout  21989ms  input_tokens=14542 output_tokens=407 cited_prs=36 unsupported_prs=0 breaking_prs_seen=0 breaking_prs_cited=0
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1294ms  input_tokens=1019 output_tokens=26 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool list_releases  641ms  arguments={"repo": "axios/axios"} result_chars=2269 remaining=40 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1921ms  input_tokens=2077 output_tokens=42 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool compare_versions  1134ms  arguments={"repo": "axios/axios", "base": "v0.27.2", "head": "v1.0.0"} result_chars=4381 remaining=39 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  4459ms  input_tokens=3586 output_tokens=25 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_release_notes  432ms  arguments={"repo": "axios/axios", "tag": "v1.0.0"} result_chars=12466 remaining=38 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  12106ms  input_tokens=7860 output_tokens=314 finish_reasons=["stop"]
```

## 06-axios

After commit 186c889 (risky release-note sections). Same input: breaking_prs_seen=3, breaking_prs_cited=3.

Totals: 4 model calls, 3 tool calls, 14569 input + 785 output tokens, list price $0.0060, 31 PRs cited.

```text
upgrade_scout.run  scout axios/axios 0.27.2 -> 1.0.0  34889ms
  gen_ai.invoke_agent  invoke_agent upgrade_scout  34889ms  input_tokens=14569 output_tokens=785 cited_prs=31 unsupported_prs=0 breaking_prs_seen=3 breaking_prs_cited=3
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  1386ms  input_tokens=1019 output_tokens=26 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool list_releases  336ms  arguments={"repo": "axios/axios"} result_chars=2269 remaining=36 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  3462ms  input_tokens=2077 output_tokens=42 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool compare_versions  254ms  arguments={"repo": "axios/axios", "base": "v0.27.2", "head": "v1.0.0"} result_chars=4381 remaining=35 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  2480ms  input_tokens=3586 output_tokens=25 finish_reasons=["tool_calls"]
    gen_ai.execute_tool  execute_tool get_release_notes  79ms  arguments={"repo": "axios/axios", "tag": "v1.0.0"} result_chars=12540 remaining=34 result_clipped=false
    gen_ai.chat  chat @cf/meta/llama-3.3-70b-instruct-fp8-fast  26891ms  input_tokens=7887 output_tokens=692 finish_reasons=["stop"]
```

## Runs in Sentry (16 Dec 2026)

| Trace | Run | Result |
| --- | --- | --- |
| 900a4712bada4c54a4e6ade9ab93004c | express 4.21.2 -> 5.0.0 | 23 spans, 17.5 s, 4 model + 3 tool calls, 13,611 in + 355 out tokens, $0.0048 list; tag_fixes 5.0.0 -> v5.0.0; 5 PRs cited |
| 4822a64e724b451b9d8f741c1d8e62ec | vite 5.4.0 -> 6.0.0, `--compare raw` | 24 spans, 25.5 s, 6 model + 5 tool calls, 39,750 in + 367 out, $0.0125; compare 52,850 chars clipped; 2 of 17 breaking PRs cited (by hand); red read_file not_found on CHANGELOG.md (fixed in 8a1a0f0) |
| ed5d52bfdb9b471c979fa0f3cf7d11cd | vite 5.4.0 -> 6.0.0, default | compare 8,250 chars; next call 4,794 input tokens (raw: 8,979); stopped by the Worker's daily_cap on the 4th model call |
