# Evals Overhaul: Voice × Context × Persona Matrix

**Date:** 2026-03-12
**Status:** Phase 1 shipped. Phases 2-4 planned.
**Author:** Garry Tan + Claude

## Vision

The platonic ideal: every voice author can create and tune their writing voice, see it evaluated across every article type by every persona, and get actionable feedback that makes their writing better over time. The system is a **writing quality engine** — not just a test suite.

```
  ┌──────────────────────────────────────────────────────────────────────────────────┐
  │                           EVALS OVERHAUL VISION                                  │
  │                                                                                  │
  │   VOICE (who writes)  ×  CONTEXT (what type)  ×  PERSONA (who judges)            │
  │                                                                                  │
  │   ┌─────────────┐     ┌──────────────────┐     ┌──────────────────────┐          │
  │   │ Garry Voice  │     │ policy_argument  │     │ PG (clarity/insight) │          │
  │   │ Author 2     │  ×  │ community_defense│  ×  │ Berkeley (partisan   │          │
  │   │ Author 3     │     │ tech_showcase    │     │   comfort)           │          │
  │   │ ...          │     │ profile_piece    │     │ Journalist (sourcing)│          │
  │   └─────────────┘     │ x_thread         │     │ Activist (passion)   │          │
  │                        │ email_digest     │     │ Investor (signal)    │          │
  │                        └──────────────────┘     │ Policy Analyst       │          │
  │                                                  │   (mechanism depth)  │          │
  │                                                  └──────────────────────┘          │
  │                                                                                  │
  │   Each cell in the matrix = one eval run with specific expectations              │
  │   Total runs = |voices| × |contexts| × |personas|                               │
  │   A voice is "healthy" when it passes all cells above threshold                  │
  └──────────────────────────────────────────────────────────────────────────────────┘
```

## Current State (Pre-Phase 1)

### What exists
- **Voices:** WritingVoice model with voice_dna, voice_guide, channel_voices JSONB, banned phrases/vocabulary. VoicePromptConcern cascade: override → post → author primary → GarryVoiceConcern fallback.
- **Contexts:** WritingContext model with slug, context_instructions, is_global. Slug-based lookup with user → global fallback. Production DB has real content. `default_context_instructions` in PostPromptBuilder as final fallback.
- **Personas:** 2 persona judges (PG approval, Berkeley reader). Opus-powered, critique-before-score pattern, parallel threaded execution.
- **Eval infrastructure:** YAML-driven test cases, PostGenerationJudge with 26 quality criteria, tiered model selection (quick/lfg/mega), S3 cost dashboard upload, persistent eval logs.

### What's broken / underutilized
- **Contexts are stubs in tests:** Fixtures had 1-sentence placeholders, causing eval-production divergence.
- **Closing discipline was hardcoded:** Not voice-configurable, caused voice_traits vs berkeley_reader tension.
- **Only 2 personas:** Missing sourcing/accuracy lens (journalism), passion lens (activism), signal-to-noise lens (investor).
- **No eval matrix:** Each test case is an island — can't systematically test "how does Voice X perform on Context Y?"
- **No feedback loop:** Persona scores don't flow back to the voice editor to help authors improve.

## Phase 1: Foundation (This PR — v1.22.0.0)

### Shipped
1. **Voice-aware closing discipline** — `resolved_closing_discipline()` in VoicePromptConcern, `garry_closing_discipline()` in GarryVoiceConcern, `channel_voices["closing"]` in WritingVoice JSONB. Admin UI textarea in Odo Voice Workbench.
2. **Context de-stubbing** — Fixtures updated with real content from `default_context_instructions`.
3. **Journalist persona** — 3rd persona judge: Pulitzer-nominated local government reporter. Evaluates sourcing, evidence quality, seek-response fairness, mechanism clarity. Article-type-specific notes for all types including community_defense ("personal testimony IS sourcing").
4. **Eval modernization** — 40+ crescendo regex → `builds_to_crescendo` LLM judge. TLDR max_chars 300→330 (15% buffer rule).
5. **Outline parse diagnostics** — Captures actual JSON::ParserError for targeted fix.
6. **Phase 1b timeout** — 300s Timeout.timeout wrapper prevents worker hang on large contexts.

### Key architectural decisions
- **No migration for closing discipline** — Uses existing `channel_voices` JSONB column, same pattern as email/chat/x_thread channel voices.
- **Journalist persona applies to ALL article types** — Including community_defense with type-specific note: "personal testimony IS sourcing."
- **Regex for facts, LLM judge for subjective quality** — 2026 eval best practice (Braintrust, Anthropic evals docs).

## Phase 2: Voice × Context Eval Matrix

### Goal
Any voice author can run "how does my voice perform across all article types?" with one command.

### Design

```
  ┌──────────────────────────────────────────────────────────────────────┐
  │                     EVAL MATRIX YAML SCHEMA                         │
  │                                                                      │
  │  # test/evals/cases/post_generation/matrix/garry_policy.yml         │
  │  matrix:                                                             │
  │    voice: garry_voice           # fixture name                       │
  │    context: policy_argument     # WritingContext slug                 │
  │    personas:                                                         │
  │      - pg_approval: 0.5                                              │
  │      - berkeley_reader: 0.5                                          │
  │      - journalist_approval: 0.5                                      │
  │    content:                                                          │
  │      tweets: [...]              # Same as current YAML format        │
  │    expectations: [...]          # Structural + quality checks        │
  │                                                                      │
  │  # Runner generates all (voice × context × persona) combinations    │
  │  # from a single source content definition                           │
  └──────────────────────────────────────────────────────────────────────┘
```

### Implementation
1. **YAML schema extension** — Add `matrix:` top-level key with `voice`, `context`, `personas` fields.
2. **Eval runner parameterization** — Runner reads matrix config, sets `WRITING_VOICE_ID` env var and resolves WritingContext by slug for each cell.
3. **Matrix report** — HTML dashboard showing voice × context grid with per-persona scores. Color-coded (green/yellow/red).
4. **Baseline comparison** — Each matrix run saves scores to S3. Next run shows delta from baseline.

### Depends on
- Phase 1 shipped (voice-aware closing, journalist persona, de-stubbed contexts)
- Eval runner refactor to support parameterized fixtures

## Phase 3: More Personas + Persona Feedback

### New personas (one at a time, validate before adding next)

**Activist persona** — "Seasoned community organizer, 20 years in Bay Area housing justice"
- Evaluates: Does it center affected communities? Does it name power structures? Does it propose action that real people can take? Does it avoid savior framing?
- Key for community_defense articles where journalist lens is insufficient.

**Investor persona** — "Partner at a growth-stage VC who reads 200 articles/week"
- Evaluates: Signal-to-noise ratio. Would you forward this to your portfolio? Is the thesis clear in the first paragraph? Does it contain non-obvious insight?
- Key for tech_showcase and policy_argument where "would a busy smart person finish this?" is the real test.

**Policy Analyst persona** — "Senior fellow at a nonpartisan state policy institute"
- Evaluates: Is the policy mechanism correct? Are the numbers right? Does it distinguish between state and local authority? Does it acknowledge implementation complexity?
- Key for policy_argument where the journalist checks sourcing but the analyst checks mechanism accuracy.

### Persona feedback loop

```
  ┌──────────────────────────────────────────────────────────────────────┐
  │                    PERSONA FEEDBACK LOOP                             │
  │                                                                      │
  │  Voice Author creates/edits voice                                    │
  │       │                                                              │
  │       ▼                                                              │
  │  System runs eval matrix (all contexts × all personas)               │
  │       │                                                              │
  │       ▼                                                              │
  │  Persona critiques surfaced in admin UI                              │
  │       │                                                              │
  │       ├── "PG says: too many words between reader and insight"       │
  │       ├── "Journalist says: claim on line 4 is unsourced"            │
  │       └── "Berkeley reader says: paragraph 3 triggered my filter"    │
  │       │                                                              │
  │       ▼                                                              │
  │  Author tunes voice DNA, closing discipline, edge case guidance      │
  │       │                                                              │
  │       ▼                                                              │
  │  Re-run matrix → compare scores → see improvement                   │
  └──────────────────────────────────────────────────────────────────────┘
```

### Implementation
1. **Persona critique cards in admin** — After voice lab eval, show each persona's critique as a card with score, delta from last run, and specific feedback.
2. **Critique history** — Store persona critiques in DB (new `VoiceEvalResult` model or extend existing). Show score trends over time.
3. **Auto-suggest improvements** — When a persona consistently scores low, generate specific voice DNA suggestions. "Your journalist score is 0.45 — try adding 'always cite specific sources by name' to your voice guide."

### Depends on
- Phase 2 (matrix infrastructure)
- Enough persona data to validate critique quality

## Phase 4: Real People as Evals

### The insight
PG and Berkeley reader aren't just test fixtures — they're **real archetypes of real readers**. The more personas we add, the more our eval suite becomes a proxy for "would real diverse humans find this worth reading?"

### Expanding the roster
As voice authors multiply, each one naturally creates eval scenarios:
- Author A's voice on policy_argument, judged by Author B's preferred personas
- Author B's community_defense, judged by the journalist + activist personas
- Cross-voice learning: "Author A's policy pieces score 0.85 on journalist but 0.4 on activist — here's what Author C does differently"

### Voice health dashboard

```
  ┌──────────────────────────────────────────────────────────────────────┐
  │                    VOICE HEALTH DASHBOARD                            │
  │                                                                      │
  │  Voice: Garry Tan (Primary)                Last eval: 2026-03-15    │
  │  ┌─────────────────┬──────┬──────┬──────┬──────┬──────┐             │
  │  │                 │  PG  │ Berk │ Jour │ Actv │ Invt │             │
  │  ├─────────────────┼──────┼──────┼──────┼──────┼──────┤             │
  │  │ policy_argument │ 0.78 │ 0.72 │ 0.81 │ 0.55 │ 0.69 │             │
  │  │ community_def   │ 0.65 │  —   │ 0.58 │ 0.82 │ 0.51 │             │
  │  │ tech_showcase   │ 0.82 │ 0.71 │ 0.67 │ 0.45 │ 0.88 │             │
  │  │ profile_piece   │ 0.75 │ 0.68 │ 0.73 │ 0.61 │ 0.55 │             │
  │  └─────────────────┴──────┴──────┴──────┴──────┴──────┘             │
  │                                                                      │
  │  ▲ Trending up: journalist_approval (+0.12 from last week)          │
  │  ▼ Needs work: activist on tech_showcase (0.45 — "no community      │
  │    impact mentioned")                                                │
  │                                                                      │
  │  [Run Full Matrix]  [Compare to Baseline]  [Export Report]           │
  └──────────────────────────────────────────────────────────────────────┘
```

### Implementation
1. **VoiceEvalResult model** — Stores per-cell scores with voice_id, context_slug, persona, score, critique, run_at.
2. **Admin dashboard** — Matrix grid view at `/admin/odo/voices/:id/health`. Color-coded cells, trend arrows, critique expand/collapse.
3. **Baseline comparison** — "This voice improved 12% on journalist_approval since last week" with diff of what changed in voice DNA.
4. **Auto-eval on voice save** — When an author saves voice changes, automatically run a quick eval (Sonnet tier) and show score deltas.

### Depends on
- Phase 3 (persona feedback loop)
- Enough voice authors to make cross-voice insights meaningful

## Phase 5: The Long Game (12+ months)

### Persona marketplace
Voice authors can create custom personas from real people they know: "My editor at the Chronicle," "My most skeptical reader," "The city council member who hates my column." Each persona is a WritingVoice-like object with backstory, evaluation criteria, and scoring rubric.

### Cross-pollination
When Author A's voice scores well on a dimension where Author B struggles, surface what's different in their voice DNA. "Author A's policy pieces score 0.85 on journalist — their voice guide says 'always cite specific statutes by name and number.' Your voice guide doesn't mention sourcing specificity."

### Eval-driven voice synthesis
Reverse the flow: instead of "write voice → eval → tune," start from "here's what a great article looks like to these personas" and generate voice DNA that would produce it. The eval suite becomes the specification, the voice DNA is the implementation.

## Key Files

| File | Role |
|------|------|
| `app/services/concerns/voice_prompt_concern.rb` | Voice cascade + `resolved_*` methods |
| `app/services/concerns/garry_voice_concern.rb` | Garry-specific fallback methods |
| `app/services/post_prompt_builder.rb` | Prompt assembly using resolved methods |
| `app/models/writing_voice.rb` | Voice model with JSONB fields |
| `app/models/writing_context.rb` | Context model with slug + instructions |
| `test/evals/judges/post_generation_judge.rb` | All persona judges + quality criteria |
| `test/evals/post_generation_eval_runner.rb` | Eval runner + YAML case loading |
| `test/evals/cases/post_generation/*.yml` | Per-case eval configurations |
| `test/fixtures/writing_contexts.yml` | Context fixtures (now de-stubbed) |

## Existing Patterns to Leverage

- **VoicePromptConcern cascade** — Already supports per-voice, per-post, per-author resolution. Phase 2 matrix just needs to set `WRITING_VOICE_ID` env var per cell.
- **PERSONA_JUDGES hash** — Data-driven. Adding a persona = write prompt method + add to hash + add to criteria + add threshold. No runner changes.
- **EvalJudgeTier** — Tiered model selection (quick=Sonnet, lfg=Opus, mega=Opus+synthesis). Matrix runs can use quick tier for rapid iteration, lfg for baselines.
- **channel_voices JSONB** — Already stores email, chat, x_thread, closing. Can store future per-channel voice overrides without migration.
- **Eval cost dashboard** — Already tracks per-model token usage and cost. Matrix runs just produce more data points.

## Anti-Patterns to Avoid

- **Don't test voices against voices.** Test voices against personas. Voices are the thing being evaluated; personas are the evaluators.
- **Don't overfit to personas.** If tuning voice DNA to score 0.9 on Berkeley reader makes it score 0.3 on journalist, the voice is gaming the eval, not improving.
- **Don't add personas faster than you can validate them.** Each persona needs 2-3 eval runs with manual score review before trusting it in the matrix.
- **Don't make the matrix a gate.** It's a feedback tool, not a shipping blocker. Low scores are information, not failures.
