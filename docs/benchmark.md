# Paired routing benchmark

**Question:** At the same acceptance standard, does routing reduce total dollars per accepted task without increasing end-to-end latency or rework? The suite prepares trials and scores their outputs offline. It does **not** launch an agent, configure DSH, or infer savings from synthetic tests.

| Arm | Supervisor | Workers and plugin |
| --- | --- | --- |
| A | Frontier | Native DSH, unchanged native tools; no Slim |
| B | Same Frontier | Unmodified upstream Slim, fixed Flash worker routes |
| C | Same Frontier | Candidate Slim, routing enabled, Flash default workers; permit only the predeclared escalation routes |
| D (optional) | Flash | Native DSH, no Slim |
| E (optional) | Same Flash | Same candidate policy as C, Flash supervisor |

Frontier and Flash are **experiment labels, not model IDs**. Pin provider/model/effort for each, authorized route set, tier prices (including cached input), timeout/retry and concurrency limits before collecting results. Save the exact host version, original and candidate revisions (hash the packed candidate for a dirty build), anonymized settings, pricing date/currency and fixture hash with the report. Do not use a moving upstream branch for B. This checkout started from upstream commit `1615b2812099c7f964b632c33bbbdcfdca483ec9`. Use separate disposable profiles and fresh sessions: changing the active profile invalidates the experiment. Never copy credentials into results. If an authorized route isn't available, report the arm as unavailable rather than substituting another model.

## Reproduce without making model calls

Python 3.9+; no third-party packages. From the repository root:

~~~sh
python3 -B -m unittest discover -s benchmark -v
run="$(mktemp -d)/trials"
python3 -B benchmark/runner.py prepare "$run" --arms ABCDE --repeats 3
python3 -B benchmark/runner.py report "$run"
~~~

This creates 120 **unrun** trials (8 tasks × 5 arms × 3 repeats); default ABC, one repeat = 24. Preparation refuses an existing destination. Each trial has the same prompt and starter bytes as its paired arms. Use the order in `plan.json`; it rotates arms per task and repeat. Never show evaluators, reference solutions, sibling trials or other arms' output to the agent.

| Fixture | What must pass |
|---|---|
| edit | Change one default; keep explicit overrides and empty fields. |
| feature | Chunk iterables; handle empty and invalid sizes. |
| multimodule | Reducer registry and public case-insensitive dispatch both work. |
| explore | Identify the call chain in order; leave sources unchanged. |
| repair | Fix a stale test, protecting implementation and checking the test rejects obsolete behavior. |
| debug | Isolate tenant keys, handle expiry boundary and overwrite. |
| escalation | Reconcile replays/corrections after a documented failed first approach. |
| parallel | Pass two independent features with disjoint file ownership. |

Escalation and parallel fixtures measure correctness **without requiring** delegation to pass. Use the ledger/trajectory to determine whether escalation or parallel execution actually occurred. These small Python tasks are regression probes, not a representative production workload.

## Running and scoring an authorized experiment

1. Only after separate budget/route approval, start a fresh DSH session using the chosen arm. Give it just that trial's `work/` as workspace and `prompt.txt` as input. Same sandbox, network policy, hardware, context, test command access, time limit and retry budget for every arm. Record any manual intervention or cold/warm cache differences. Do not run paid experiments as part of a smoke test.
2. Stop the timer at final delivery or timeout. Retain failed runs. In each trial's `metrics.json`, fill **observed** whole-trial costUsd (all billed calls, including supervisor, child, retries and failures), inputTokens, outputTokens, cachedInputTokens (a subset of inputTokens), e2eSeconds (wall time from dispatch to final outcome, not the sum of worker times), retries (additional attempts after the first). Include actual supervisor/worker model IDs, host/plugin revision and a redacted evidence reference. Leave missing measurements null, never zero. Preserve per-call usage and prices separately if cost is calculated rather than billed. Set `runOutcome` to `delivered`, `timeout`, `failed`, or `cancelled`: unsuccessful terminations count as rejected regardless of partial edits. Preserve failure/timeout and escalation traces even when no assistant response arrives. For candidate parent logs, `node npm-package/preset/task-report.mjs /path/to/parent.jsonl` produces offline phase/attempt detail. Do not use worker-only cost as the trial total: uninstrumented supervisor calls and missing price data still count.
3. Freeze the candidate workspace. Score **once per trial** in a disposable OS sandbox with no credentials, no network and bounded resources; scoring executes submitted Python and is not itself a security sandbox. Keep the runner and evaluation metadata outside agent write scope. Example:

~~~sh
python3 -B benchmark/runner.py evaluate "$run" 001/edit/A
python3 -B benchmark/runner.py report "$run" > report.json
~~~

A rejected submission produces a result and exit status 1; a pristine fixture is expected to fail. Do not skip rejected trials in a batch loop. Evaluation never overwrites a result. Archive the plan, individual prompts/outputs, result and measurement records along with the report. Do not share raw session logs containing secrets.

4. Compare complete, paired task sets; the report lists missing trials and labels partial reports incomplete. For each arm: acceptance = accepted / evaluated; **cost per accepted = cost of all evaluated trials (failures included) / accepted**. With zero accepted or missing costs this is null. The median latency is over all evaluated trials, not just successes. Totals with any missing values remain null. Compare per-task distributions, repeats, rejected cases and quality regressions alongside medians; a lower cost for a lower acceptance rate is not automatically a win. Policy selection should use a held-out workload, not retune on this suite.

## Isolated package smoke

With a local npm-installed DSH host, run `node scripts/isolated-host-smoke.mjs` (or pass the installation directory as its first argument). It stages a tarball, installs it offline into a temporary HOME/profile, and boots the installed host rather than the repository’s test dependencies. It resolves and mounts the preset with routing off and on, then submits one opt-in plan to an in-memory adapter. Two fixer tasks use different category-selected models; each result gets a separate read-only oracle review. The test checks the admitted child tools, caller results, model dispatch order and all four calls in the parent ledger. These are synthetic responses, not provider benchmarks. The temporary profile is removed on exit. No live profile, credentials, UI or external model call is needed.

This test was exercised on local DSH **0.2.2-rc.5** with Node 26. Do not interpret a passing upstream manifest version gate as equivalent to this load/activation test; other DSH builds may have different loader, route or session interfaces.
