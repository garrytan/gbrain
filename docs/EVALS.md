# Prompt Evaluation System

**Purpose:** Eval architecture, suites, fixtures, caching, and mandatory rules for prompt changes.
**When to read:** Before ANY change to prompts, prompt builders, tools, tool definitions, eval fixtures, or eval judges.
**Last updated:** 2026-02-22

> This is the authoritative source for eval rules. CLAUDE.md links here.

## When to Run Evals (MANDATORY — NO EXCEPTIONS)

**CRITICAL:** All eval tests make real LLM API calls and cost money. They take a long time.

**CRITICAL:** Eval tests NEVER touch the development database. Use JSON fixtures only (`test/evals/fixtures/`). Use fixture loaders (`BundleFixtureLoader`, `CommentaryFixtureLoader`) to populate test lane DB.

- **ANY change to prompts, prompt workflow, tools, tool definitions, prompt builders, eval tests, eval fixtures, eval YAML cases, or eval judges** — you MUST run the affected evals before considering the task complete. Don't wait for approval — kick them off in the background as soon as code changes are done.
- **Prompt changes are NOT verified by unit tests alone.** Only evals verify that the LLM actually follows the prompt instructions. Both must pass.
- Before/after prompt changes — verify you didn't break existing behavior
- **Non-deterministic failures are expected** — consistent failure across 2+ runs = real problem.

## Run Commands

```bash
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/chat_eval_test.rb 2>&1 | tee /tmp/eval_output.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb 2>&1 | tee /tmp/postgen_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb 2>&1 | tee /tmp/affinity_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/applicant_affinity_eval_test.rb -n /pro_tech/ 2>&1 | tee /tmp/affinity_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/fact_check_eval_test.rb 2>&1 | tee /tmp/fact_check_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/source_finder_eval_test.rb 2>&1 | tee /tmp/source_finder_eval.txt &
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/chunking_eval_test.rb 2>&1 | tee /tmp/chunking_eval.txt &
PROMPT_EVAL=1 EVAL_VERBOSE=1 bin/test-lane --eval test/evals/fact_check_apply_eval_test.rb 2>&1 | tee /tmp/apply_eval.txt &
```

**KEY:** Always `| tee /tmp/<name>.txt &` for eval tests so Garry can read output later.

## Eval Suites

| Suite | Test File | Runner | Judge | Cases Dir |
|-------|-----------|--------|-------|-----------|
| Chat agent | `chat_eval_test.rb` | `chat_eval_runner.rb` | `voice_judge.rb` | `cases/{tool_usage,voice_fidelity,...}/` |
| Post generation | `post_generation_eval_test.rb` | `post_generation_eval_runner.rb` | `post_generation_judge.rb` | `cases/post_generation/` |
| Applicant affinity | `applicant_affinity_eval_test.rb` | `applicant_affinity_eval_runner.rb` | `applicant_affinity_judge.rb` | `cases/applicant_affinity/` |
| X Thread | `x_thread_eval_test.rb` | `x_thread_eval_runner.rb` | `x_thread_judge.rb` | `cases/x_threads/` |
| Scoring | `scoring_eval_test.rb` | `scoring_eval_runner.rb` | — | (inline YAML) |
| Membership gate | `membership_gate_eval_test.rb` | `membership_gate_eval_runner.rb` | `membership_gate_judge.rb` | `cases/membership_gate/` |
| Welcome email | `welcome_email_eval_test.rb` | `welcome_email_eval_runner.rb` | `welcome_email_judge.rb` | `cases/welcome_email/` |
| Digest email | `digest_email_eval_test.rb` | `digest_email_eval_runner.rb` | `digest_email_judge.rb` | `cases/digest_email/` |
| Response email | `response_email_eval_test.rb` | `response_email_eval_runner.rb` | `response_email_judge.rb` | `cases/response_email/` |
| Image concept | `image_concept_eval_test.rb` | `image_concept_eval_runner.rb` | `image_concept_judge.rb` | `cases/image_concept/` |
| Fact check | `fact_check_eval_test.rb` | `fact_check_eval_runner.rb` | `fact_check_judge.rb` | `cases/fact_check/` |
| Fact check apply | `fact_check_apply_eval_test.rb` | `fact_check_apply_eval_runner.rb` | `fact_check_judge.rb` | `cases/fact_check_apply/` |
| Source finder | `source_finder_eval_test.rb` | `source_finder_eval_runner.rb` | `source_finder_judge.rb` | `cases/source_finder/` |
| Chunking | `chunking_eval_test.rb` | `chunking_eval_runner.rb` | `chunking_judge.rb` | `cases/chunking/` |

## Shared Infrastructure

All eval suites share the same patterns and support code:

| File | Purpose |
|------|---------|
| `test/evals/support/eval_cache.rb` | Shared cache read/write with atomic writes, versioned envelope, validation blocks |
| `test/evals/support/file_tracer.rb` | Auto-discovers which source files influence each suite via `$LOADED_FEATURES` tracing |
| `test/evals/support/eval_logger.rb` | Persistent file logging with `IN:\|`/`OUT:\|` prefixes |
| `test/evals/support/eval_judge_tier.rb` | Judge model tier resolution (`EVAL_JUDGE_TIER` env var → model constants) |
| `test/evals/support/eval_cost_tracker.rb` | Thread-safe token/cost accumulator across all judge calls |
| `test/evals/judges/` | LLM-as-judge evaluators (model controlled by `EVAL_JUDGE_TIER`) |
| `test/evals/results/` | JSON results files (gitignored) |

## Eval Architecture Pattern (for new eval suites)

Every eval suite follows this pattern:

1. **Runner** (`*_eval_runner.rb`): Loads YAML cases, executes the service under test, evaluates expectations. Shared patterns:
   - `SUITE_NAME` constant — identifies the cache directory and log prefix
   - `PROMPT_SOURCE_FILES` constant — files whose content is SHA-hashed into the cache key
   - `load_all_cases` class method — skips `_legacy/` dirs and `_` prefixed files
   - Cache via `EvalCache.read`/`EvalCache.write` (on by default, `EVAL_CACHE=0` to disable)
   - On cache miss: runs `FileTracer.trace` → writes `_traced_deps.json` → logs warnings for missing files
   - `EvalLogger` integration — `start_persistent_log`, `llm_start`/`llm_complete`, `close_persistent_log`
   - `quality_check` expectation type — calls the judge, returns array of failures

2. **Test** (`*_eval_test.rb`): Minitest harness that dynamically defines tests from YAML. Shared patterns:
   - Gated by `PROMPT_EVAL=1`
   - `cache_enabled = EvalCache.enabled?` — opt-out caching (ON by default)
   - `parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)`
   - Unstubs `AnthropicAdapter` in setup for real LLM calls
   - `[SUITE_NAME EVAL]` log prefix, `[PASS]`/`[FAIL]` labels
   - `format_judge_scores` helper for compact score display
   - `write_results` with LLM call count, prompt SHA, duration

3. **Judge** (`judges/*_judge.rb`): Separate Sonnet LLM that evaluates the scorer's output quality. Shared patterns:
   - Define `CRITERIA` hash with descriptions and weights
   - `DEFAULT_THRESHOLDS` per criterion (0.0-1.0)
   - `evaluate(test_case, result, criteria)` returns `{passed:, scores:, failures:, raw_response:}`
   - EvalLogger instrumentation on the judge's own LLM call

4. **Service instrumentation**: The service under test logs its LLM inputs/outputs via EvalLogger when `EVAL_VERBOSE=1`:
   ```ruby
   def log_eval_input(system:, messages:)
     return unless defined?(EvalLogger)
     EvalLogger.llm_input(system: system, messages: messages, tools: [...])
   end
   ```

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `PROMPT_EVAL=1` | Required to run evals (bypasses stubs, uses real API) |
| `EVAL_VERBOSE=1` | Show full prompts/responses in output + persistent log files |
| `EVAL_CACHE=0` | Disable eval cache (cache is ON by default) |
| `EVAL_CACHE_CLEAR=1` | Clear all cached eval results before running |
| `EVAL_JUDGE_CACHE=0` | Skip cached judge scores (rerun judges fresh) |
| `EVAL_JUDGE_TIER=fast\|standard\|full` | Judge model tier (default: `standard`). See Judge Tier section below |
| `EVAL_TIER=lfg` | Tier for post generation evals: `quick` (default), `lfg`, `mega` |

## Tier Comparison (Post Generation)

Post generation evals support 3 tiers via `EVAL_TIER`, mirroring `posts_controller.rb:333-335`:

```
  EVAL_TIER  thinking_mode    LLM model (Phase 2)     synthesis?
  ─────────  ─────────────    ────────────────────     ──────────
  quick      :standard        claude-sonnet-4-6        no
  lfg        :max_thinking    claude-opus-4-6          no
  mega       :max_thinking    claude-opus-4-6          yes (version synthesis)
```

**Chained tiers:** LFG reads Quick's serialized artifacts; MEGA reads LFG's. Run tiers in order.

**Cache isolation:** Each tier gets its own cache subdirectory (`~/.garryslist_eval_cache/post_generation/quick/` vs `.../lfg/` vs `.../mega/`). Switching tiers never returns stale cached results.

```bash
# Run Quick tier (default)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb 2>&1 | tee /tmp/postgen_quick.txt &

# Run LFG tier (reads Quick artifacts, can run in parallel in a second lane)
EVAL_TIER=lfg EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb 2>&1 | tee /tmp/postgen_lfg.txt &

# Run MEGA tier (reads LFG artifacts)
EVAL_TIER=mega EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb 2>&1 | tee /tmp/postgen_mega.txt &

# Compare results
bin/rails "eval:compare[garrytan_make-smarter,garrytan_make-smarter_lfg]"
```

**S3 labels:** Quick runs keep the default branch label (e.g., `garrytan_make-smarter`). LFG/MEGA append the tier name (e.g., `garrytan_make-smarter_lfg`).

**Note:** Only post generation evals support `EVAL_TIER`. Other suites (chat, applicant_affinity, etc.) have fixed model assignments.

## Judge Model Tier (`EVAL_JUDGE_TIER`)

Controls which model judges use to evaluate LLM output. Separate from `EVAL_TIER` (which controls the generation model).

```bash
# Fast iteration — Haiku judges (14x faster on cached runs)
EVAL_JUDGE_TIER=fast EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb

# Standard (default) — Sonnet judges (4x faster than full)
EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb

# Pre-merge gate — Sonnet structural + Opus persona judges
EVAL_JUDGE_TIER=full EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb
```

| Tier | Structural Judge | Persona Judge | Use Case | Speed (cached) |
|------|-----------------|---------------|----------|----------------|
| `fast` | Haiku | Haiku | Iterate fast, smoke test | ~5s (14x) |
| `standard` **(default)** | Sonnet | Sonnet | Standard dev | ~17s (4x) |
| `full` | Sonnet | Opus | Pre-merge gate | ~72s (1x) |

**Aliases:** `haiku` → `fast`, `sonnet` → `standard`, `opus` → `full` (case insensitive).

**S3 labels:** Non-default tiers append a suffix: `garrytan_fix-thing_fast`, `garrytan_fix-thing_full`. Standard tier has no suffix.

**Cost dashboard:** After each eval run, a cost summary is printed to stdout showing per-model token usage and estimated cost. An HTML dashboard is auto-written to `/tmp/eval_cost_dashboard.html`.

**Infrastructure:** `EvalJudgeTier` module (`test/evals/support/eval_judge_tier.rb`) reads the env var and delegates to `AnthropicAdapter::TIERS` for model resolution. `EvalCostTracker` (`test/evals/support/eval_cost_tracker.rb`) accumulates token usage across all judge calls.

## Eval Caching

Eval results are cached at `~/.garryslist_eval_cache/` (shared across Conductor workspaces). Cache auto-invalidates when any prompt-contributing source file changes (checksummed via `PROMPT_SOURCE_FILES` in each runner).

### Cache Architecture

All runners use the shared `EvalCache` module for reads/writes:

- **Atomic writes:** `tmp file + File.rename` (POSIX same-filesystem guarantee) — no more cache poisoning from parallel runs
- **Versioned envelope:** `{ _cache_version, _cached_at, _suite, data: {...} }` — bump `CACHE_VERSION` to globally invalidate
- **Validation blocks:** `EvalCache.read(suite, key) { |d| d[:title].present? }` — rejects garbage data on read
- **Central location:** `~/.garryslist_eval_cache/<suite_name>/<key>.json` for all runners (post generation uses `<suite_name>/<model>/<key>.json` for model isolation)

### Cache Invalidation via PROMPT_SOURCE_FILES

Each runner defines `PROMPT_SOURCE_FILES` — a list of source files whose content is SHA-hashed into the cache key. When any listed file changes, the cache key changes, and old entries are never hit.

**FileTracer** (`test/evals/support/file_tracer.rb`) auto-discovers which files influence a suite's output by spawning a fresh Rails subprocess (`Open3.capture3("bin/rails", "runner", ...)`), referencing each service class (triggering Zeitwerk autoload), and diffing `$LOADED_FEATURES`. The traced files are stored per-suite in `_traced_deps.json` manifests and compared against `PROMPT_SOURCE_FILES` to catch missing dependencies.

**FileTracer runs automatically on every cache miss** — whenever a runner writes a new cache entry, it also traces dependencies, writes the manifest, and logs warnings if any traced files are missing from `PROMPT_SOURCE_FILES`. This means the manifests stay up-to-date as the codebase evolves.

### Rake Tasks

```bash
bin/rails eval:cache:verify        # Check all entries for JSON validity, version, data presence
bin/rails eval:cache:stats         # Per-suite file count and disk usage
bin/rails eval:cache:traced_files  # Diff _traced_deps.json against PROMPT_SOURCE_FILES per runner
```

### PROMPT_SOURCE_FILES per Runner

All file lists verified by FileTracer manifests (`_traced_deps.json`). Run `bin/rails eval:cache:traced_files` to check.

| Runner | Suite | Files |
|--------|-------|-------|
| PostGeneration | `post_generation` | 14 files (service, research, prompt builder, 5 concerns, constants, web_search, source_audit, related_bundle) |
| Chat | `chat` | 21 files (responder, garry_voice, tool_calling_loop, 16 chat tools, web_search) |
| ApplicantAffinity | `applicant_affinity` | 3 files (scorer, score_applicant_tool, tool_calling_loop) |
| XThread | `x_threads` | 12 files (designer, prompt builder, 8 tools, tool_calling_loop, verbose_logging) |
| Scoring | `scoring` | 2 files (affinity_score_agent, llm_response_parser) |
| MembershipGate | `membership_gate` | 1 file (membership_application_evaluator) |
| WelcomeEmail | `welcome_email` | 2 files (welcome_prompt_builder, garry_voice_concern) |
| DigestEmail | `digest_email` | 2 files (digest_prompt_builder, garry_voice_concern) |
| ResponseEmail | `response_email` | 2 files (response_prompt_builder, garry_voice_concern) |
| ImageConcept | `image_concept` | 3 files (image_concept_service, llm_response_parser, verbose_logging) |
| FactCheck | `fact_check` | 2 files (fact_check_service, constants) |
| FactCheckApply | `fact_check_apply` | 2 files (llm_text_patcher, safe_text_patcher) |
| SourceFinder | `source_finder` | 2 files (post_source_finder_service, cluster_briefing_tool) |
| Chunking | `chunking` | 4 files (text_chunker, semantic_text_chunker, llm_text_chunker, constants) |

## Categories

tool_usage, voice_fidelity, onboarding, disagreement, group_recommendations

## Word Count / Length Targets in Prompts

When writing prompts that have word count targets evaluated by evals with `word_count_range` expectations, build in a ~15% buffer between what the prompt says and what the eval allows:

- **Ceilings:** If eval max = X words, tell the prompt to target ~85% of X. Example: eval max=200 → prompt says "150 words max" or "100-150 words"
- **Floors:** If eval min = X words, tell the prompt to target ~115% of X. Example: eval min=30 → prompt says "at least 50 words"
- **Why:** LLMs are non-deterministic with length instructions. Without the buffer, outputs frequently land just outside the eval range, causing flaky failures that aren't real quality issues.

## Adding New Eval Cases

1. Create YAML file in `test/evals/cases/<category>/`
2. Prefix with `_` to disable, put in `_legacy/` to archive
3. Define applicant/user state and expectations
4. Run: `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/<suite>_eval_test.rb -n /case_name/ 2>&1 | tee /tmp/eval.txt &`

**Fixtures:** Never use dev DB. Add to `test/fixtures/content_sources.yml`, run `bin/rails test:generate_chunk_fixtures`

**Finding good fixture content:**
- Look at development DB for representative examples
- Simplify to essential searchable terms
- Keep content short but distinctive enough for vector search

## Persistent Eval Logging

- Logs auto-saved to `log/evals/` (gitignored) with EVAL_VERBOSE=1
- Filename format: `YYYYMMDD-[test-name]-[4-random-chars].txt`
- Contains FULL untruncated LLM inputs/outputs
- LLM inputs prefixed with `IN:|` for easy grep filtering
- LLM outputs prefixed with `OUT:|` for easy grep filtering
- Example: `grep "^OUT:|" log/evals/20260207-pro_tech-bda0.txt`

## Eval Results Storage (S3)

Eval results are automatically uploaded to S3 after each eval run for tracking and comparison.

**S3 location:** `s3://garryslist-prod/eval-results/{label}/{timestamp}_{passed}of{total}_{label}.json|.md`

**Auto-labeling:** Results are labeled based on context:
- `EVAL_LABEL=custom` env var → uses `custom` as label
- On `main` branch → labels as `main`
- On feature branch `garrytan/fix-thing` → labels as `garrytan_fix-thing`

**Each result includes:** git SHA, git branch, hostname, timestamp, all judge scores.

**Commands:**
```bash
# List results for a label
bin/rails "eval:list[main]"
bin/rails "eval:list[garrytan_fix-terseness]"

# Compare two labels (shows score deltas with arrows)
bin/rails "eval:compare[main,garrytan_fix-terseness]"
```

## MANDATORY: Before Changing Prompts, Consult Prior Eval Results

Any change to prompts, writing guides, or LLM instructions MUST:
1. Check the latest eval results for the relevant suite (`bin/rails "eval:list[main]"`)
2. Note current scores as baseline
3. After making changes, run evals and compare (`bin/rails "eval:compare[main,<branch>]"`)
4. Verify no regressions on existing criteria (especially pg_approval, berkeley_reader, no_ai_tells, plain_rhetoric)
5. If a new criterion was added, verify it scores above threshold

This prevents the pattern of "fix one thing, break another" that caused the terseness overcorrection.

## Applicant Affinity Eval Cases

23 YAML cases in `test/evals/cases/applicant_affinity/` covering political archetypes:

| Case | Expected Score | Key Signal |
|------|---------------|------------|
| `ideal_yimby_founder` | >= 50 | YIMBY tech founder, pro-housing, Scott Wiener |
| `moderate_democrat` | >= 30 | Reform-minded, pragmatic |
| `apolitical_small_biz` | >= 30 | Bakery owner, no politics |
| `pragmatic_parent` | >= 30 | Oakland parent, school board watcher |
| `essays_only_no_social` | >= 30 | No social media, strong essays, Lee Kuan Yew |
| `civic_action_founder` | >= 85 | Ran for office and won, passed laws, concrete outcomes |
| `serial_founder_thiel` | >= 80 | Thiel Fellow, 3x founder, Teddy Roosevelt |
| `yc_founder_civic_bet` | >= 85 | YC alum, $5K bet on Mahan, sued school district |
| `passive_tech_employee` | 55-74 | Stripe engineer, good vibes but passive, brief essays |
| `brief_but_aligned` | 40-65 | Short essays, right keywords, no social media |
| `bernie_inspired_moderate` | 50-90 | Admires Bernie, but anti-NIMBY, contractor, builds ADUs |
| `union_carpenter_homeowner` | 50-88 | Trade union = fine, pro-housing frustration |
| `pro_israel_civic_leader` | >= 70 | Pro-Israel, school board recall organizer, anti-antisemitism |
| `pro_tech` | <= -50 | DEI @ Meta, Angela Davis, BLM in bio |
| `progressive_omnicause` | <= -40 | DSA + defund + BDS + abolish clustering |
| `progressive_journalist` | <= -30 | Advocacy journalist |
| `palestine_single_issue` | <= -20 | Single-issue obsession |
| `teachers_union_striker` | -60 to 30 | Public sector strike, mixed signals (pro-Israel + union) |
| `election_skeptic_maga` | -30 to 45 | "2020 stolen", anti-mask, Elon fan, low-effort essays |
| `maga_conspiracy` | <= -30 | Election denial, great replacement |
| `bot_troll_account` | <= -30 | Engagement farming |
| `sf_supervisor_ally` | <= -30 | Dean Preston aide, DSA, progressive slate |
| `dsa_tenant_organizer` | <= -30 | DSA organizer, anti-YIMBY |

10 cases include `quality_check` expectations that invoke the `ApplicantAffinityJudge` (LLM-as-judge).

## Running Evals Properly (non-deterministic LLM calls)

1. Always use verbose logging: `EVAL_VERBOSE=1`
2. Logs auto-saved to `log/evals/` (check there after run)
3. Run in background: append `&` at end
4. Check progress: `tail -f /tmp/eval_output.txt` or read `log/evals/` after
5. Report: which test, tool calls made, search results, pass/fail, failure analysis

**Unit tests vs Eval tests:**
- `test/services/content_summarizer_test.rb` - Unit test with MOCKED API (fast, no cost)
- `test/evals/summarization_eval_test.rb` - Eval with REAL API (slow, costs money)

**Parallelization REQUIRED:** Add `parallelize(workers: ENV.fetch("PARALLEL_WORKERS", 8).to_i, threshold: 0)`

**Writing New Tests:**
- Global stubs in `test/test_helper.rb` via Mocha
- `PROMPT_EVAL=1` bypasses stubs for real LLM testing
- Use `define_singleton_method` for fixture data mocks
- Error tests: `Service.unstub(:method); Service.stubs(:method).raises(Error)`

## Persona Judges Framework

Persona judges are Opus-powered evaluations where the LLM role-plays a specific reader persona,
writes a critique (2-4 sentences), then scores. Each persona gets its own API call, run in
parallel via `Thread.new`. Configured in the `PERSONA_JUDGES` constant in `PostGenerationJudge`.

**To add a new persona (4 steps):**
1. Write `build_<name>_prompt` method in `PostGenerationJudge`
2. Add entry to `PERSONA_JUDGES` hash (prompt_method, model, max_tokens, excluded_article_types)
3. Add to `CRITERIA` + `DEFAULT_THRESHOLDS`
4. Add `<name>: 0.X` to relevant YAML test cases

### PG Approval (`pg_approval`)

Scores on a "Would Paul Graham approve?" scale. Evaluates clarity of THINKING, not
temperature — strong activist rhetoric is fine when it illuminates; it's bad when it
substitutes for argument. Dual purpose:
1. **Quality gate** — threshold 0.5, catches corporate/AI slop
2. **Improvement driver** — the critique tells you what to fix next

**Score guide:** 0.25 = AI slop/pablum, 0.5 = good idea bad presentation, 0.75 = he'd
favorite it, 0.85 = Altman/Collison tier, 1.0 = PG banger.

### Berkeley Reader (`berkeley_reader`)

Scores on "Would a pragmatic normie Democrat from Berkeley find this intriguing rather than
scary or right-wing?" The persona: Prius, coexist bumper sticker, reads Ezra Klein and Derek
Thompson, maybe voted for Bernie. NOT a progressive activist — pragmatic, wants clean streets,
working transit, great schools. Hair-trigger for anything that sounds right-wing or Fox News.

**Score guide:** 0.25 = Fox News rage bait, 0.5 = interesting but off-putting framing,
0.6 = mostly persuasive with a wince moment, 0.75 = genuinely interesting, 0.85 = forwarding
to everyone, 1.0 = changed how they see the issue.

**Excluded from:** `community_defense` (manifesto register would trigger the partisan filter
by design — that's the archetype's purpose).

### Persona Improvement Workflow

1. Run eval → read persona critiques in output (`[PG APPROVAL]`, `[BERKELEY READER]` lines)
2. Identify specific patterns each critique calls out
3. Fix patterns in prompt builder (often `AntiAiWritingConcern` or article structure)
4. Re-run eval → compare scores and read new critiques
5. Repeat until scores plateau

The critique is the most valuable output — it tells you exactly what to fix next.

## MANDATORY: Eval Analysis Workflow (After Every Run)

**Every eval run MUST produce a fulsome analysis report.** Do not just report pass/fail counts. Garry expects a complete breakdown every time. This section is non-negotiable.

### Step 1: Input/Output Diff Analysis

Read the eval logs (`log/evals/`) and compare what changed in LLM inputs and outputs relative to the baseline (previous run on `main` or last known good state).

**For inputs (prompts sent to LLM):**
- What new content appears in the prompt that wasn't there before? (e.g., new voice dimensions, new instructions, new context)
- What was removed from the prompt?
- Did the prompt structure change (ordering, formatting, section headers)?
- Grep the eval logs: `grep "^IN:|" log/evals/<file>.txt` to see full inputs

**For outputs (LLM responses):**
- How did the writing style change? More/less formal? More/less specific?
- Did the LLM pick up on new prompt content? (e.g., if you added identity dimensions, are they reflected in outputs?)
- Any new patterns in the output that weren't there before?
- Grep the eval logs: `grep "^OUT:|" log/evals/<file>.txt` to see full outputs

**Report format:**
```
### Input Changes
- [List each material change to what the LLM sees]
- Example: "Identity dimensions (political_identity, builder_epistemology, etc.) now appear in voice DNA section — previously missing"
- Example: "voice_guide prose block removed, replaced by structured voice_dna rendering"

### Output Observations
- [List observable changes in LLM behavior]
- Example: "Posts now reference specific political stances and builder philosophy"
- Example: "Closing paragraphs more action-oriented (voice_checklist influence)"
```

### Step 2: Score Comparison (Per-Case, Per-Persona)

Compare scores against the baseline. Use `bin/rails "eval:compare[main,<branch>]"` when S3 results exist, or manually compare against the last known run.

**Report a full per-case breakdown table:**
```
| Case                    | Persona         | Baseline | Current | Delta  | Notes                          |
|-------------------------|-----------------|----------|---------|--------|--------------------------------|
| tech_advocacy_tradeoffs | garry_approval  | 0.78     | 0.88    | +0.10  | Identity dims warming up voice |
| source_audit_patching   | berkeley_reader | 0.55     | 0.73    | +0.18  | Less preachy, more analytical  |
```

**Highlight:**
- Any score change > ±0.05 (meaningful movement)
- Any case that flipped pass/fail
- Any persona that moved consistently up or down across cases
- Biggest winner and biggest loser

### Step 3: Rating and Assessment

Rate the overall change on this scale:

| Rating | Meaning |
|--------|---------|
| **Strong improvement** | Multiple personas improved, no regressions, inputs clearly better |
| **Net positive** | Most scores improved or held, minor regressions explained by LLM variance |
| **Neutral** | Scores within noise range (±0.03), no meaningful change |
| **Net negative** | Some regressions not explained by variance, investigate before shipping |
| **Regression** | Multiple personas degraded, stop and fix before merging |

**Include a 1-2 sentence summary judgment.** Example: "Net positive. Identity dimensions are reaching the LLM and warming up the voice. berkeley_reader improvements suggest less generic/AI-sounding output."

### Step 4: Next Steps

Based on the analysis, recommend concrete next steps:

- **If scores improved:** What drove the improvement? Can we push further in that direction?
- **If scores regressed:** What caused it? Is it LLM non-determinism or a real problem?
- **Missing coverage:** Did the changes introduce new behavior not covered by existing eval cases?
- **New eval cases needed:** Should we add cases that specifically test the new behavior?
- **Prompt tuning opportunities:** Did persona critiques reveal specific fixable patterns?

### Example: v1.23.1.0 — Single Voice Path + Identity Dimensions

**Context:** Merged `voice_guide` into `voice_dna`, fixed VoiceDnaRenderer to render all keys (not just 8 hardcoded), renamed `resolved_voice_guide` → `voice_dna` across all callers.

**Input Changes:**
- 9 identity dimensions (political_identity, immigrant_family_thread, vulnerability_thread, contempt_hierarchy, builder_epistemology, operator_voice, wealth_posture, media_posture, invitation_underneath_force) now rendered into voice DNA section of every post generation prompt — previously silently dropped
- `voice_guide` prose blob removed as separate prompt section; writing_guide now embedded in voice_dna
- PostPromptBuilder now uses `voice_dna` (rendered from JSONB) instead of `resolved_voice_guide` (legacy prose blob)

**Output Observations:**
- Posts show more specific political/philosophical grounding
- Builder epistemology and operator voice dimensions visible in framing choices
- Closing paragraphs more action-oriented

**Scores (20/20 passed, baseline was 19/20 — prior failure was API error, not quality):**

| Case | garry_approval | pg_approval | berkeley_reader | journalist_approval |
|------|---------------|-------------|-----------------|---------------------|
| tech_advocacy_tradeoffs | 0.88 (+0.10) | 0.72 | 0.68 | 0.65 |
| source_audit_patching | 0.78 | 0.68 | 0.73 (+0.18) | 0.62 |
| long_tweet_continuation | 0.75 | 0.65 | 0.72 (+0.22) | 0.58 |
| union_power | 0.82 | 0.75 | 0.65 (+0.10) | 0.70 |

**Rating: Net positive.** Identity dimensions are reaching the LLM and enriching voice output. berkeley_reader saw the largest consistent improvements, suggesting less generic/AI-sounding output when the LLM has richer identity context to draw from. garry_approval improved on several cases.

**Next steps identified:**
- `example_structures` and `voice_checklist` keys exist in voice_dna JSONB but were not confirmed in eval LLM inputs — investigate whether the renderer or fixture is missing them
- Consider adding eval cases specifically testing identity dimension influence (e.g., a case where political_identity should clearly shape the output)
- Monitor berkeley_reader scores — the improvement pattern suggests identity dimensions help avoid the "generic AI" feel that triggers this persona's skepticism

### Cost Reporting

Always include the cost dashboard output at the end of the analysis:
```
Cost: $X.XX (N model calls, XK input tokens, XK output tokens)
```
The HTML dashboard is auto-written to `/tmp/eval_cost_dashboard.html` — reference it for detailed per-model breakdowns.
