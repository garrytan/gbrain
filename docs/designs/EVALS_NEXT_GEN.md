# Evals Next Gen — Future Improvements

**Status:** Design doc — ideas prioritized but not scheduled
**Last updated:** 2026-03-07

## Context

With `EVAL_JUDGE_TIER` (fast/standard/full), evals are 4-14x faster for cached
re-runs. This doc captures the next wave of improvements.

## P1 — Do Next

### Deterministic Checks

Replace LLM judges for criteria that can be checked with code:
- `valid_structure` — regex/JSON parse for format compliance
- `no_self_quoting` — regex for article headline in output
- `no_ai_tells` — wordlist scan for banned phrases

Eliminates 3-5 criteria from the LLM judge call, reducing cost and removing
non-determinism for checks that don't need an LLM.

**Effort:** S-M

### Correlation Tracking

`bin/rails "eval:correlate[full,standard]"` rake task. Runs same cases at two
tiers, computes Pearson/Spearman correlation per criterion.

Proves which criteria Haiku/Sonnet handle reliably (r >= 0.8 = safe to
downgrade permanently). Data-driven tier decisions instead of gut feel.

**Effort:** M

## P2 — When Data Exists

### Stage-1 / Stage-2 Pipeline

Haiku runs ALL cases (broad, cheap). Sonnet/Opus runs on sampled subset or
high-risk criteria (factual accuracy, bias/libel, persona judgments).

**Depends on:** Correlation tracking data showing which criteria are safe at
lower tiers.

**Effort:** M

### Case Sampling

`EVAL_SAMPLE=N` env var. Runs N random cases instead of all, stratified by
category, with pinned canary cases that always run.

**Effort:** S

### Odo Alignment

Shared `ModelTier` module used by both `EvalJudgeTier` and
`VoiceLabRun::MODEL_TIERS`. Currently `AnthropicAdapter::TIERS` is the
shared foundation; this would add a thin app-level wrapper.

**Effort:** S

## P3 — Long Term

### Per-Criterion Routing

Route each criterion to cheapest viable model based on correlation data.
The 12-month ideal. Some criteria (structure checks) can always use Haiku;
others (persona judgments) may always need Opus.

**Effort:** L

### Haiku Pre-Filter

If Haiku scores < 0.3 or > 0.7, skip expensive judge (clear-cut cases).
Only escalate to Sonnet/Opus for borderline scores.

**Effort:** M

### Drift Detection

Rolling baseline of judge scores on main. Flag only statistically significant
regressions (> 2σ). Eliminates false alarms from LLM non-determinism.

**Effort:** M-L

### Batch Judge Calls

Combine all criteria into single Haiku call for `fast` tier (23 criteria → 1
call instead of 3). Fewer API calls, lower latency.

**Effort:** M
