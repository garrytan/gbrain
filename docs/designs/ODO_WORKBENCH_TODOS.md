# Odo Workbench — Master Backlog

> **Last updated:** 2026-03-29

Voice extraction, voice lab, and admin tooling for per-user writing profiles.
Replaces the monolithic `GarryVoiceConcern` (284 lines) with database-backed
`WritingVoice` + `WritingContext` records that can be extracted, versioned,
tested, and iterated.

**PR Roadmap:**
- PR 1: Eval Gate (~290 LOC) — **SHIPPED.** WritingVoice path wired, all evals pass at parity.
- PR 2: Voice Extraction Wizard (~700 LOC) — **PARTIALLY BUILT.** Backend services exist (WritingSampleAnalyzerService, VoiceExtractionService, VoiceSampleIngester, AnalyzeWritingSampleJob, SynthesizeVoiceJob, DiscoverArticlesJob). Admin UI controllers/views for voice CRUD exist. Extraction wizard UI (4-step Stimulus controller) not yet built.
- PR 3: Voice Lab + Admin UI Polish (~500 LOC) — **PARTIALLY BUILT.** VoiceLabService, VoiceLabAutoEvaluator, LabController (generate, run_eval, auto_eval, polling) all exist. Side-by-side sandbox comparison UI and Stimulus controllers (odo-lab, odo-tags, odo-editable) not yet built.

## Design Philosophy

### Voice vs Context Separation

The system separates HOW you write (voice) from WHAT setting you write in (context):

- **WritingVoice** = style DNA. Tone, rhythm, banned phrases, signature phrases,
  vocabulary rules. Belongs to a user. One primary per user. Example: "Garry's Voice"
  is direct, punchy, occasionally profane, names names, no hedging.

- **WritingContext** = article engine. The rules for a specific type of content.
  Can be global (ships with platform) or personal (user-specific clone).
  Example: "Policy Argument" says evidence carries the argument, end with a
  specific pathway for change, not a rhetorical question.

This separation means: a new writer can use their own voice with the same
4 article engines. Or Garry can write a policy argument and a tech showcase
with the same voice but different structural guidance.

### GarryVoiceConcern as Fallback

GarryVoiceConcern (284 lines) remains the canonical fallback. It is NOT deleted.
Every `resolved_*` method in VoicePromptConcern follows this pattern:
```ruby
def resolved_X
  return garry_X unless voice_source
  voice_source.X.presence || garry_X
end
```
Feature flag `DISABLE_WRITING_VOICES=1` forces fallback to GarryVoiceConcern always.
This is the safety valve for production incidents.

### VoiceDnaRenderer Parity

`VoiceDnaRenderer` (72 LOC) converts the voice_dna JSONB hash into prompt-ready
prose that must be token-comparable to `GarryVoiceConcern#voice_dna` output.
Any divergence between the two paths causes silent eval score regression.
The seed migration populates WritingVoice fields by calling GarryVoiceConcern
methods directly, ensuring exact content parity.

## System Architecture

```
+-----------------------------------------------------------------------------+
|  1. VOICE EXTRACTION (PR 2)                        STATUS: BACKEND DONE |
|                                                                              |
|  Writing Samples --> ContentBundle --> WritingSampleAnalyzerService           |
|  (text/URL/YT/PDF)   (voice_extraction)  (Sonnet, per-sample analysis)      |
|                           |                    |                             |
|                           v                    v                             |
|                      ContentSources      VoiceExtractionService              |
|                      [:voice_analysis]   (Opus, synthesize all samples)      |
|                                                |                             |
|                                                v                             |
|                                          WritingVoice (draft -> active)      |
+----------------------------------------------+------------------------------+
                                                |
           +------------------------------------+------------------+
           v                                    v                  v
   +---------------+                  +-----------------+  +------------+
   | WritingVoice   | EXISTS          | WritingContext   |  | Content    |
   | (HOW you write)| (model+migr.)  | (WHAT setting)   |  | Bundle     |
   |                |                 |                  |  | (source    |
   | voice_dna      |                 | slug             |  |  material) |
   | voice_guide    |                 | context_instrs   |  |            |
   | channel_voices |                 | is_global        |  | Real       |
   | trait_schema   |                 |                  |  | bundles    |
   | banned_*       |                 | 4 global seeded: |  | in dev/    |
   | vocab_rules    |                 | policy_argument  |  | prod DB    |
   | edge_case_guid |                 | community_defense|  |            |
   |                |                 | tech_showcase    |  | EXISTS     |
   | paper_trail    |                 | profile_piece    |  | (model +   |
   | has_many       |                 |                  |  |  pipeline) |
   |  :voice_lab_runs                 | paper_trail      |  |            |
   +-------+-------+                 +--------+---------+  +-----+------+
           |                                  |                  |
           v                                  v                  v
   +------------------------------------------------------------------------+
   |  2. VOICE RESOLUTION LAYER                     STATUS: EXISTS (PR 1)    |
   |                                                                         |
   |  VoicePromptConcern (app/services/concerns/voice_prompt_concern.rb)     |
   |    voice_source --> WritingVoice.primary_for(user)                      |
   |    +-- found  -> use WritingVoice fields via resolved_* methods         |
   |    +-- nil    -> fall back to GarryVoiceConcern                         |
   |                                                                         |
   |  Methods: resolved_voice_dna, resolved_voice_guide,                     |
   |           resolved_voice_trait_schema, resolved_context_instructions,    |
   |           resolved_email_voice, resolved_chat_voice,                    |
   |           resolved_vocabulary_rules, resolved_edge_case_guidance,       |
   |           resolved_banned_phrases, resolved_banned_vocabulary           |
   |                                                                         |
   |  Feature flag: DISABLE_WRITING_VOICES=1 forces fallback                 |
   |                                                                         |
   |  VoiceDnaRenderer (app/services/voice_dna_renderer.rb) EXISTS           |
   |    voice_dna JSONB -> prompt-ready prose                                |
   +-------------------------------+----------------------------------------+
                                   |
                                   v
   +------------------------------------------------------------------------+
   |  3. PROMPT BUILDERS (5 services)                STATUS: EXISTS (PR 1)   |
   |                                                                         |
   |  PostPromptBuilder ------- voice_mandate_section()                      |
   |  PostResearchService        + resolved_context_instructions()           |
   |  DigestPromptBuilder                                                    |
   |  WelcomePromptBuilder ---- resolved_voice_dna()                         |
   |  ResponsePromptBuilder      + resolved_email_voice()                    |
   |                                                                         |
   |  PostPromptBuilder decomposition (PR 1):                                |
   |    format_type_specific_voice_instructions (160 lines, DELETED)         |
   |    -> voice_mandate_section (stays in PPB: byline, bridge,              |
   |       screenshottable lines, kitchen-table, anti-zombie closing)        |
   |    -> article_engine_instructions (case statement, fallback for         |
   |       resolved_context_instructions when WritingContext not found)       |
   +-------------------------------+----------------------------------------+
                                   |
                                   v
   +------------------------------------------------------------------------+
   |  4. EVAL GATE (4 suites)                         STATUS: EXISTS         |
   |                                                                         |
   |  post_generation_eval    <-- ship gate for PR 1                         |
   |  digest_email_eval       <-- ship gate for PR 1                         |
   |  welcome_email_eval      <-- ship gate for PR 1                         |
   |  response_email_eval     <-- ship gate for PR 1                         |
   |                                                                         |
   |  Parity test: DISABLE_WRITING_VOICES=1 baseline vs WritingVoice path    |
   |  WritingVoice path must match or exceed on EVERY criterion              |
   +------------------------------------------------------------------------+

   +------------------------------------------------------------------------+
   |  5. VOICE LAB (PR 3)                          STATUS: BACKEND DONE    |
   |                                                                         |
   |  VoiceLabRun    EXISTS (model + migration + MODEL_TIERS config)         |
   |    fast:     Haiku    ~5s   ~$0.04                                      |
   |    standard: Sonnet   ~15s  ~$0.10                                      |
   |    full:     Opus     ~45s  ~$0.50                                      |
   |  VoiceLabService         NOT BUILT -- A/B gen through real pipeline     |
   |  VoiceJudge              NOT BUILT -- parameterized auto-scoring        |
   |  Sandbox UI              NOT BUILT -- voice picker, side-by-side output |
   +------------------------------------------------------------------------+

   +------------------------------------------------------------------------+
   |  6. ADMIN UI (PR 3)                            STATUS: CRUD DONE      |
   |                                                                         |
   |  /admin/odo                    -- user listing                          |
   |  /admin/odo/users/:id          -- workbench (sidebar + content pane)    |
   |  /admin/odo/sandbox            -- voice lab sandbox                     |
   |  Stimulus controllers          -- wizard, lab, tags, editable           |
   |  Version history modal         -- paper_trail versions + revert         |
   +------------------------------------------------------------------------+
```

## What Already Exists

| Component | Status | Location |
|-----------|--------|----------|
| WritingVoice model | Done | `app/models/writing_voice.rb` (77 LOC) |
| WritingContext model | Done | `app/models/writing_context.rb` (41 LOC) |
| VoiceLabRun model | Done | `app/models/voice_lab_run.rb` (25 LOC) |
| DB migrations (3 tables) | Done | `db/migrate/20260307100000-100002` |
| Seed migration (voice_dna + 4 contexts) | Done | `db/migrate/20260307100004` |
| VoiceDnaRenderer | Done | `app/services/voice_dna_renderer.rb` (72 LOC) |
| VoicePromptConcern (partial) | Done | `app/services/concerns/voice_prompt_concern.rb` (76 LOC) |
| GarryVoiceConcern | Done | `app/services/concerns/garry_voice_concern.rb` (284 LOC) |
| ContentBundle voice_extraction type | Done | `app/models/content_bundle.rb` enum |
| paper_trail on WritingVoice + WritingContext | Done | `has_paper_trail` in both models |
| VoicePromptConcern tests | Done | `test/services/voice_prompt_concern_test.rb` (97 LOC) |
| VoiceDnaRenderer tests | Done | `test/services/voice_dna_renderer_test.rb` (61 LOC) |
| Writing voice fixtures | Done | `test/fixtures/writing_voices.yml` (38 LOC) |
| WritingSampleAnalyzerService | Done | `app/services/writing_sample_analyzer_service.rb` (100+ LOC) |
| VoiceExtractionService | Done | `app/services/voice_extraction_service.rb` (50+ LOC) |
| VoiceSampleIngester | Done | `app/services/voice_sample_ingester.rb` (60+ LOC) |
| VoiceLabService | Done | `app/services/voice_lab_service.rb` (80+ LOC) |
| VoiceLabAutoEvaluator | Done | `app/services/voice_lab_auto_evaluator.rb` (60 LOC) |
| VoiceJudge (auto-eval) | Done | Integrated into VoiceLabAutoEvaluator |
| Admin UI (Odo pages) | Done | `app/controllers/admin/odo/` (voices, contexts, lab, workbench) |
| Admin views | Done | `app/views/admin/odo/` (CRUD + extraction wizard + lab) |
| Background jobs | Done | SynthesizeVoiceJob, AnalyzeWritingSampleJob, DiscoverArticlesJob, VoiceLabGenerationJob |
| Stimulus controllers | Not built | odo-wizard, odo-lab, odo-tags, odo-editable |

## Field Mapping Reference

GarryVoiceConcern method -> WritingVoice column (seeded in migration):

```
GarryVoiceConcern method/constant        -> WritingVoice field        -> Prompt builder method
-----------------------------------------------------------------------------------------------
voice_dna (hash)                         -> voice_dna (jsonb)         -> resolved_voice_dna
garry_voice_guide(article_type:)         -> voice_guide (text)        -> resolved_voice_guide
sounds_like_garry_schema                 -> voice_trait_schema (jsonb) -> resolved_voice_trait_schema
email_voice_section                      -> channel_voices["email"]   -> resolved_email_voice
chat_voice_section                       -> channel_voices["chat"]    -> resolved_chat_voice
garry_vocabulary_rules                   -> vocabulary_rules (text*)   -> resolved_vocabulary_rules
garry_voice_edge_case_guidance           -> edge_case_guidance (text)  -> resolved_edge_case_guidance
BANNED_PHRASES (constant, 22 items)      -> banned_phrases (jsonb[])  -> resolved_banned_phrases
BANNED_VOCABULARY (constant, 30 items)   -> banned_vocabulary (jsonb[])-> resolved_banned_vocabulary
```
*vocabulary_rules stores bare string in JSONB column (convention documented in model)

## Key Architectural Decisions (from PR 1 review)

These decisions apply across all PRs and should be preserved:

| ID | Decision | Rationale |
|----|----------|-----------|
| 1A | Decomposition parity test required | Assert `voice_mandate_section + article_engine_instructions` == old `format_type_specific_voice_instructions` output. Catches whitespace bugs before eval gate. |
| 2B | LlmEmailWriter: add `banned_list:` param, don't thread through writers in V1 | Model concern can't include VoicePromptConcern (no `resolve_author`). Backward compatible signature change. Threading deferred to when a non-Garry voice needs different banned phrases. |
| 5B | VoiceHelper class in seed migration | Standard Rails pattern. Includes GarryVoiceConcern to call methods directly -- safe because all methods are pure string/hash returns with no side effects. |
| 8A | Steps 2c + 3a MUST be in same commit | Renaming fallback from `format_type_specific_voice_instructions` -> `article_engine_instructions` in VoicePromptConcern MUST ship atomically with the PostPromptBuilder decomposition and the TestBuilder method rename. |
| 10B | Leave `article_type:` param on `resolved_voice_guide` | Dead param for now. Future-compatible if per-type voice guides are needed. |
| 14A | Run ALL 4 eval suites as ship gate | All 5 prompt builders are modified. Post-only eval is insufficient. |
| 17B | Override `resolve_author` in PostPromptBuilder + PostResearchService only | Returns `@post&.user`. Other builders use default (Garry lookup). Minimal diff. |

---

## PR 1: Eval Gate — SHIPPED

**Goal:** Wire WritingVoice path through all 5 prompt builders, pass all 4 eval suites at parity.
**Status:** Merged and live in production.
**Est. LOC:** ~290

### Summary of Work
1. **Seed migration** -- populate all WritingVoice fields from GarryVoiceConcern
2. **VoicePromptConcern fixes** -- `.presence` fallback, `StatementInvalid` rescue, observability log
3. **4 new `resolved_*` methods** -- email_voice, chat_voice, vocabulary_rules, edge_case_guidance
4. **PostPromptBuilder decomposition** -- `format_type_specific_voice_instructions` (160 lines) ->
   `voice_mandate_section` + `article_engine_instructions`
5. **Integrate VoicePromptConcern** into all 5 prompt builders
6. **LlmEmailWriter** -- add `banned_list:` keyword param (backward compatible, not threaded)
7. **13 new unit tests** + decomposition parity test
8. **7 bisectable commits**

### Prompt Builder Integration Map

```
PostPromptBuilder (1667 LOC):
  + include VoicePromptConcern
  Line 144: format_type_specific_voice_instructions -> voice_mandate_section + resolved_context_instructions
  Line 146: garry_voice_guide(article_type:) -> resolved_voice_guide(article_type:)
  Line 519: garry_vocabulary_rules -> resolved_vocabulary_rules
  resolve_author: @post&.user

PostResearchService (1992 LOC):
  + include VoicePromptConcern
  Line 522: garry_voice_edge_case_guidance -> resolved_edge_case_guidance
  Line 527: garry_voice_guide -> resolved_voice_guide
  Line 1461: sounds_like_garry_schema -> resolved_voice_trait_schema
  Does NOT use resolved_context_instructions (determines article_type, doesn't consume it)
  resolve_author: @post&.user

DigestPromptBuilder:
  + include VoicePromptConcern
  Line 386: email_voice_section -> resolved_email_voice

WelcomePromptBuilder:
  + include VoicePromptConcern
  Line 28: voice_dna -> resolved_voice_dna
  Line 29: email_voice_section -> resolved_email_voice

ResponsePromptBuilder:
  + include VoicePromptConcern
  Line 43: voice_dna -> resolved_voice_dna
  Line 44: email_voice_section -> resolved_email_voice
```

### Verification
```bash
# All unit tests
bin/test-lane

# Frontend
npm run test

# E2E
bin/e2e

# Eval baseline (GarryVoiceConcern fallback)
DISABLE_WRITING_VOICES=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb
DISABLE_WRITING_VOICES=1 bin/test-lane --eval test/evals/digest_email_eval_test.rb
DISABLE_WRITING_VOICES=1 bin/test-lane --eval test/evals/welcome_email_eval_test.rb
DISABLE_WRITING_VOICES=1 bin/test-lane --eval test/evals/response_email_eval_test.rb

# Eval with WritingVoice path (must match or exceed baseline)
bin/test-lane --eval test/evals/post_generation_eval_test.rb
bin/test-lane --eval test/evals/digest_email_eval_test.rb
bin/test-lane --eval test/evals/welcome_email_eval_test.rb
bin/test-lane --eval test/evals/response_email_eval_test.rb
```

### Failure Modes (PR 1)
```
CODEPATH                    | FAILURE MODE          | RESCUED? | TESTED? | USER SEES
----------------------------+-----------------------+----------+---------+-----------------
voice_source                | DB timeout            | Yes      | Yes     | Nothing (fallback)
voice_source                | Table missing (deploy)| Yes      | Yes     | Nothing (fallback)
resolved_context_instrs     | Table missing (deploy)| Yes      | Yes     | Nothing (fallback)
resolved_voice_dna          | Empty voice_dna {}    | Yes      | Yes     | Nothing (fallback)
resolved_voice_guide        | Nil voice_guide       | Yes      | Yes     | Nothing (fallback)
resolved_email_voice        | Nil channel_voices    | Yes      | Yes     | Nothing (fallback)
resolved_chat_voice         | Nil channel_voices    | Yes      | Yes     | Nothing (fallback)
resolved_vocabulary_rules   | Nil vocabulary_rules  | Yes      | Yes     | Nothing (fallback)
resolved_edge_case_guidance | Nil edge_case_guid    | Yes      | Yes     | Nothing (fallback)
Seed migration              | User not found        | Yes      | N/A     | Nothing (skip)
Decomposition whitespace    | Prompt token diff     | N/A      | Yes     | Eval drift
```

---

## PR 2: Voice Extraction Wizard

**Goal:** Admin can paste text / URLs / YouTube links / upload files -> AI extracts a voice profile.
**Depends on:** PR 1 merged
**Est. LOC:** ~700

### New Services

#### WritingSampleAnalyzerService
Sonnet per-sample analysis. For each writing sample, extracts:
- Sentence patterns (average length, variation, opener types)
- Vocabulary register (formal/informal, domain-specific terms, profanity level)
- Emotional tone and register shifts
- Rhetorical devices (juxtaposition, lists, rhetorical questions, repetition)
- Opening and closing patterns
- Specifics usage (names, numbers, dates, places vs vague attributions)
- Signature phrases and recurring constructions

Output stored in ContentSource metadata under `voice_analysis` key.
Each sample is analyzed independently so we can show per-sample cards in the wizard.

#### VoiceExtractionService
Opus synthesis. Takes ALL per-sample analyses and synthesizes a unified voice profile.
This is the expensive, high-quality step -- uses Opus because voice synthesis requires
nuanced judgment about what's signal vs noise across samples.

Populates all WritingVoice fields:
- voice_dna (structured hash: core_energy, tonal_signature, rhythm, hates, does,
  signature_phrases, anti_patterns)
- voice_guide (prose: the main prompt text equivalent to garry_voice_guide)
- voice_trait_schema (jsonb: sounds_like schema with trait enum + scoring guidance)
- channel_voices (email voice rules, chat voice rules)
- vocabulary_rules (prose: terms to avoid, preferred alternatives)
- edge_case_guidance (prose: how to handle sources with no obvious hook)
- banned_phrases (array: AI-tell phrases to avoid)
- banned_vocabulary (array: statistical AI-tell words)

### New Jobs
- **AnalyzeWritingSampleJob** -- Enqueued per ContentSource in the extraction bundle.
  Calls WritingSampleAnalyzerService. Updates ContentSource metadata.
  Idempotent -- can be retried safely.
- **ExtractVoiceJob** -- Enqueued after all samples analyzed (checked via
  ContentBundle completeness). Calls VoiceExtractionService. Updates WritingVoice
  status from `extracting` -> `active` (or stays `draft` if admin wants to review first).
  Creates a paper_trail version.

### Content Pipeline Integration
- ContentBundle `voice_extraction` type already exists in the enum
- Reuse existing infrastructure:
  - **FirecrawlService** -- URL scraping (handles paywalls via Captain fallback)
  - **YouTube transcript** fetching (existing YT support in content pipeline)
  - **PDF/document support** (existing content processing)
  - **ContentSource creation** -- standard pipeline
- New ContentSources get a voice-analysis-specific source_type or metadata flag
- WritingVoice.extraction_bundle_id links back to the ContentBundle

### Voice Extraction State Machine
```
WritingVoice lifecycle during extraction:

  User clicks "Extract from Samples"
       |
       v
  WritingVoice created (status: draft)
       |
       v
  ContentBundle created (bundle_type: voice_extraction)
       |
       v
  Sources ingested -> ContentSources created
       |                    |
       v                    v
  status: extracting   AnalyzeWritingSampleJob (per source)
       |                    |
       |                    v
       |              All analyzed? -> ExtractVoiceJob
       |                                  |
       v                                  v
  Wizard Step 3: Synthesis shown      WritingVoice fields populated
       |
       v
  Admin reviews + edits
       |
       +-- "Save as Draft" -> status: draft
       +-- "Activate" -> status: active, creates paper_trail version
```

### 4-Step Wizard UI (Turbo + Stimulus)

#### Step 1: Input Sources
- Large textarea accepting:
  - Pasted text (bulk -- treated as one sample)
  - URLs (one per line, auto-detected, scraped via FirecrawlService)
  - YouTube links (auto-detected, downloaded + transcribed)
- File upload zone (drag-and-drop or click):
  - Accepts: `.txt`, `.md`, `.pdf`, `.docx`, `.zip` (containing any of the above)
- "Add Sources" button processes everything into a ContentBundle
- Progress display: each source with status (pending -> processing -> done -> error)
- Turbo Stream updates for real-time progress

#### Step 2: Per-Sample Analysis
- Shows each sample with:
  - Title (filename, URL, or "Pasted text") + word count
  - Expandable analysis card showing all observations from WritingSampleAnalyzerService
  - Error state with retry button if analysis failed
- "Analyze All" button + individual "Re-analyze" per sample
- Polling for completion (Turbo Stream or stimulus polling controller)

#### Step 3: Synthesis
- Side-by-side layout:
  - Left: synthesized voice profile (each section as an editable prose block)
  - Right: source observations (collapsed per-sample, expandable for reference)
- Each section editable before finalizing
- "Regenerate" button to re-run VoiceExtractionService
- Admin can tweak the synthesis before moving to Step 4

#### Step 4: Review & Activate
- Full voice profile in final form (read-only preview)
- "Save as Draft" or "Activate" buttons
- Activate creates a paper_trail version and sets is_primary if desired

### Stimulus Controller
- `odo-wizard` controller:
  - Step state management (which step is visible)
  - File upload handling (drag-and-drop, progress)
  - Progress polling for analysis and synthesis steps
  - Step validation (can't advance until sources processed / samples analyzed)

### Eval Impact
- No prompt changes -> no eval regression risk from PR 2 itself
- New eval suite for extraction quality deferred to P3 (needs enough extractions to calibrate)

---

## PR 3: Voice Lab + Admin UI Polish

**Goal:** A/B voice comparison sandbox + full admin CRUD for voices and contexts.
**Depends on:** PR 2 merged
**Est. LOC:** ~500

### Voice Lab

#### VoiceLabService
Generates content through the real PostPromptBuilder pipeline using a specified
WritingVoice + WritingContext + ContentBundle (real source material from dev/prod DB).
This is NOT a mock generation -- it runs the actual Phase 1 + Phase 2 pipeline
so the output is representative of production quality.

Result stored in VoiceLabRun (model already exists with MODEL_TIERS config).

#### VoiceJudge
Auto-scores generated content against the voice profile. Key difference from
existing eval judges: parameterized by WritingVoice, not hardcoded to Garry's criteria.

Scoring dimensions (derived from voice_dna):
- Voice fidelity (does it sound like THIS voice?)
- Trait coverage (did it use the voice traits from the schema?)
- Banned phrase compliance (zero tolerance)
- Vocabulary compliance (banned vocabulary absent?)
- Channel appropriateness (post vs email vs chat conventions followed?)

Scores stored in VoiceLabRun columns (TBD -- may need migration to add score columns).

#### Sandbox UI (`/admin/odo/sandbox`)
- **Top bar:** Voice A dropdown, Voice B dropdown, Context dropdown, concept textarea
- **Model picker:** Segmented control -- Fast (Haiku ~5s ~$0.04) | Standard (Sonnet ~15s ~$0.10) | Full (Opus ~45s ~$0.50)
- **Length toggle:** Quick (200-400 words) | Full (800+ words)
- **Generate button** with loading states showing estimated time
- **Two-column output:** Voice A result left, Voice B result right
  - Each shows: title, rendered markdown body, generation time, token count, cost
  - "Copy" button per output
  - "Run Eval" button per output -> VoiceJudge scores inline

### Admin UI -- Full Page Specs

#### Design System for Odo Pages
- Muted patriotic colors: Slate 700/800 primary, Rose 700/800 accent, Gray scale text
- Tailwind v4, Stimulus.js, Turbo
- Open layouts, avoid unnecessary boxes, spacing-first visual hierarchy
- 14px mobile / 16px desktop body text, left-aligned
- No truncation -- admins need to see everything
- Loading states on ALL server actions
- Mobile: sidebar becomes drawer (reuse `sidebar_controller.js`)

#### `/admin/odo` -- User Listing (Workbench Entry)
- List of admin users, each clickable
- Show: user name, email, avatar, count of voices + contexts they own
- Admin-only for now but UI should feel like a user-level tool, not a settings page

#### `/admin/odo/users/:id` -- User Workbench
- **Left sidebar nav** (persistent, ~250px):
  - Section: "Voices" header with list of user's voices
    - Each voice: name + status badge (draft/active/archived)
    - Selected state highlighted
    - "+ New Voice" button at bottom
  - Section: "Contexts" header with list of contexts
    - Each context: name + "Global" or "Personal" badge
    - "+ New Context" button at bottom
  - Each item clickable -> updates right content pane via Turbo Frame
- **Right content pane** (flex-1):
  - Shows selected voice or context detail
  - Default state (nothing selected): overview/stats

#### Voice Detail View (selected in left nav)
- **Header:** Voice name, status badge, "Set Primary" toggle, "Extract from Samples"
  wizard button, version indicator ("v3 -- 2 days ago")
- **Content** -- editable prose blocks and lists:
  - Core Energy (prose)
  - Tonal Signature (prose)
  - Rhythm (prose)
  - Hates (editable list -- add/remove items)
  - Does (editable list)
  - Signature Phrases (editable list)
  - Anti-Patterns (editable list)
  - Banned Phrases (tag list -- add/remove)
  - Banned Vocabulary (tag list -- add/remove)
  - Channel Voices (tabs: Post / Email / Chat, each a prose editor)
  - Voice Guide (large prose editor -- the main prompt text)
  - Vocabulary Rules (prose editor)
  - Edge Case Guidance (prose editor)
  - Voice Trait Schema (structured display -- trait name + description, read-only or advanced edit)
- **Version history button** -> modal showing:
  - List of versions with timestamps (from paper_trail)
  - Diff viewer (like post versions)
  - Eval scores per version (if lab runs exist)
  - "Revert to this version" button (creates new version as copy, not destructive)

#### Context Detail View (selected in left nav)
- **Header:** Context name, slug, "Global" / "Personal" toggle, "Clone" button (for global contexts)
- **Content:**
  - Description (what this context is for)
  - Context Instructions (the "Article Engine" prose -- main editor)
  - Context Profile (structured JSON editor for metadata, if needed)
  - Closing Style guidance
  - Exemptions / special rules

### Stimulus Controllers
- `odo-lab` -- sandbox generation, polling for results, output display, copy button
- `odo-tags` -- tag list management (add/remove) for banned phrases/vocabulary
- `odo-editable` -- inline prose editing for voice/context text fields
- Reuse existing `sidebar_controller.js` for mobile drawer behavior
- Turbo Frames for content pane updates when selecting different voices/contexts

---

## Future Work (P3+)

Items deferred beyond the 3-PR roadmap. Each has enough context to pick up cold.

### Voice Evolution
- **Auto-update voice from published post feedback** -- When an admin edits a generated
  post before publishing, capture the diff as a voice refinement signal. Periodically
  re-run VoiceExtractionService with original samples + edit diffs to evolve the voice.
  **Why:** Voices drift as writing style evolves. Manual re-extraction is tedious.
  **Effort:** L. **Depends on:** PR 2 shipped + enough published posts with admin edits (~20+).

### Voice Transfer Learning
- **Start from existing voice, adapt** -- Clone a WritingVoice and feed new samples to
  adapt it. Useful for new writers who want to start from Garry's voice and diverge.
  **Why:** Cold-start voice extraction needs 5-10 quality samples. Transfer cuts that to 2-3.
  **Effort:** M. **Depends on:** PR 2.

### Chat Integration
- **garry_agent.txt reads from WritingVoice** -- Replace hardcoded voice instructions in
  `config/system_prompts/garry_agent.txt` with `resolved_voice_dna` + `resolved_chat_voice`.
  **Why:** Chat voice and post voice drift if maintained separately. Currently chat uses its
  own copy of voice DNA -- not wired through VoicePromptConcern.
  **Effort:** M. **Depends on:** PR 1 (VoicePromptConcern resolved_* methods exist).
  **Files:** `app/services/chat_responder_service.rb`, `config/system_prompts/garry_agent.txt`

### Contributing Writer Self-Service
- **Non-admin voice extraction** -- Expose extraction wizard to approved contributing writers
  so they can create their own voice profiles. Requires auth scoping + rate limiting on
  LLM calls (extraction is expensive: ~$0.50-2.00 per extraction).
  **Effort:** M. **Depends on:** PR 2 + contributing writer role exists in the system.

### Per-Voice Banned Phrases in Email Pipeline
- **Thread `banned_list:` through writer services** -- LlmEmailWriter already has the
  `banned_list:` keyword param (added in PR 1, Decision 2B). Wire it through
  DigestWriterService, WelcomeEmailGenerator, ResponseGenerationService to use
  `resolved_banned_phrases` instead of hardcoded `BANNED_PHRASES`.
  **Why:** Different voices may have different banned phrases (e.g., Garry bans em dashes
  but another writer might use them intentionally).
  **Effort:** S. **Depends on:** A non-Garry voice that needs different banned phrases.
  **Files:** `app/models/concerns/llm_email_writer.rb` (call sites at line 52),
  `app/services/digest_writer_service.rb`, `app/services/welcome_email_generator.rb`,
  `app/services/response_generation_service.rb`

### Admin-Specific Voice Profiles (from TODOS.md)
- **Per-admin voice profiles from edit diffs** -- When different admins edit generated
  content differently, build per-admin voice profiles from their edit patterns.
  The infrastructure is PR 2 (voice extraction) + PR 3 (admin UI). The unique part:
  instead of writing SAMPLES, the input is EDIT DIFFS (before/after of admin rewrites).
  WritingSampleAnalyzerService would need a "diff mode" that analyzes what was changed
  and why, not just the final text.
  **Effort:** L. **Depends on:** PR 2 + 20+ edits per non-Garry admin.

### VoiceLabRun Analytics Dashboard
- **Admin dashboard for lab run history** -- Show all VoiceLabRun records with scores,
  model tier, cost, generation time. Filter by voice, context, date range. Aggregate
  stats: avg score by voice, score trends over versions.
  **Effort:** M. **Depends on:** PR 3 (lab runs being generated).

### VoiceDnaRenderer Drift Detection
- **Alert when VoiceDnaRenderer output diverges from GarryVoiceConcern** -- Automated
  test or CI check that compares `VoiceDnaRenderer.render(voice.voice_dna)` against
  `GarryVoiceConcern#voice_dna` output. Alert on divergence >0 tokens.
  **Why:** If someone updates GarryVoiceConcern without updating the seed data, the two
  paths produce different prompts -> silent quality regression.
  **Effort:** S. **Depends on:** PR 1 (both paths active).

### Archetype-Specific LLM Judges
- **Per-context judges** -- VoiceJudge uses generic criteria. Each WritingContext
  (policy_argument, community_defense, tech_showcase, profile_piece) could have its
  own judge rubric tuned to that article type's success criteria.
  **Effort:** L. **Depends on:** PR 3 + enough lab runs to calibrate per-type judges.

### Voice Extraction Eval Suite
- **Automated quality checks for extracted voices** -- Given a set of known writing
  samples and a reference voice profile, assert that VoiceExtractionService produces
  a profile that scores above threshold on key dimensions. Needs ground truth data.
  **Effort:** M. **Depends on:** PR 2 + enough extractions to establish baselines.

### God Class Decomposition -- PostPromptBuilder (from TODOS.md)
- **PostPromptBuilder (1667 LOC)** -- PR 1's `voice_mandate_section` + `article_engine_instructions`
  decomposition is a first step. Further extraction targets:
  - Research context formatting (~200 LOC, lines 1310-1504)
  - Evidence/citation assembly (~150 LOC)
  - Headline/subtitle generation (~100 LOC)
  **Partially addressed by:** PR 1. Full decomposition is separate work.
  **Effort:** L. **Depends on:** PR 1 shipped + eval baselines stable.

---

## Testing Strategy

### PR 1: Unit Tests + Eval Parity
- 13 new unit tests in `voice_prompt_concern_test.rb` + `post_prompt_builder_test.rb`
- Decomposition parity test (voice_mandate_section + article_engine_instructions == old method)
- ALL 4 eval suites: baseline (DISABLE_WRITING_VOICES=1) vs WritingVoice path

### PR 2: Service Tests + Integration
- WritingSampleAnalyzerService unit tests (happy path, error handling, retries)
- VoiceExtractionService unit tests (synthesis from multiple analyses)
- Job tests (AnalyzeWritingSampleJob, ExtractVoiceJob)
- Integration test: full extraction pipeline from samples -> active voice
- System test: wizard step navigation

### PR 3: Lab Tests + UI
- VoiceLabService unit tests (generation through real pipeline)
- VoiceJudge unit tests (scoring against voice profile)
- System tests for admin UI CRUD
- Sandbox integration test

### Ongoing: Drift Detection
- VoiceDnaRenderer parity test (GarryVoiceConcern output == VoiceDnaRenderer output)
- Decomposition parity test (catches whitespace drift)
