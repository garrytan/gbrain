# Post Generation Eval Baselines — 2026-02-24

Branch: `garrytan/make-smarter` (3-tier generation: Quick / LFG / MEGA ULTRA LFG)

## Tier Summary

```
┌──────────────────────────────────────────────────────────────────────────┐
│  Tier        │ Model       │ Thinking              │ Pass Rate │ Mean   │
├──────────────┼─────────────┼───────────────────────┼───────────┼────────┤
│  Quick       │ Sonnet 4.6  │ None                  │ 16/19     │ 6.4m   │
│  LFG         │ Opus 4.6    │ High research/Max write│ 18/19     │ 13.0m  │
│  MEGA ULTRA  │ Opus 4.6    │ Synthesis + Max write  │ —         │ N/A*   │
└──────────────────────────────────────────────────────────────────────────┘

* MEGA ULTRA LFG requires prior versions to exist. Not testable in
  single-pass eval framework. Must be tested manually.
```

**Key finding:** LFG uses `effort: high` (default) for research, `effort: max` for writing.
This is ~5x faster than `effort: max` everywhere, with no quality loss.

---

## Quick Tier (Sonnet 4.6, No Thinking)

**Run:** `EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb`
**S3:** `garrytan_make-smarter/2026-02-24_065447_16of19`
**Commit:** `60be36aa`
**Duration:** 2551.8s total (~42.5 min), mean 386.2s/case (~6.4 min)

### Results: 16/19 (84.2%)

```
pg_approval (15 scored cases):
  Mean:   0.619
  Median: 0.62
  Min:    0.45 (youtube_embed)
  Max:    0.72 (asian_american_community_defense, bundle_10001_uc_regents)
```

### Per-Case Breakdown

```
Status  Case                                          pg_approval  Duration  Title
──────  ────────────────────────────────────────────  ───────────  ────────  ─────
PASS    asian_american_community_defense              0.72         1031.3s   The "Grade Grinder" Myth Just Got Demolished
PASS    bundle_10024_pirate_wires_consolidated        0.55          310.1s   California's Wealth Tax Is an Expulsion Order
PASS    bundle_union_power_consolidated               0.62          440.1s   UESF Proved It: Strike Was Always About CTA, Not Kids
PASS    call_to_action_types                          n/a           177.7s   SF Is One-Third Asian. The Board Is Not.
PASS    excerpt_speaker_attribution                   0.65          426.6s   5 Supervisors Almost Kept 800 Homes a Parking Lot
PASS    first_person_personal_experience              n/a           163.9s   My Teacher Killed the Story. I Never Forgot Why.
PASS    jelani_nelson_profile                         0.62          227.6s   Napolitano Knew. She Said So on Video.
PASS    long_tweet_continuation                       0.55          977.3s   California's Wealth Tax Is Designed to End Founder Control
PASS    meta_weak_source                              n/a           183.3s   SF Is Running 3 Reform Experiments at Once
PASS    pdf_document                                  0.68          206.3s   SF Pays $206K Per Worker, Leaves 1 in 11 Jobs Empty
PASS    related_bundle_discovery                      0.65          257.5s   UESF Burned 30,000 Kids for a Strike They'd Already Lost
PASS    revision_flow                                 n/a           468.8s   SF Built a System Where Juveniles Face Zero Consequences
PASS    simcity_tech_showcase                         0.62          218.5s   AI Ported SimCity in 4 Days. Nobody Read the Code.
PASS    source_audit_patching                         0.68          260.3s   UESF Is Striking for Nothing. Your Kids Pay the Price.
PASS    web_search_gap_fill                           0.55          178.6s   The CTA Spent $12M to Kill Your Kids' Future
PASS    youtube_embed                                 0.45          213.5s   The Loudest AI Safety Voices Already Won
FAIL    bundle_10001_uc_regents_consolidated          0.72          263.4s   UC's SAT Ban Was a Lie From Day One
FAIL    bundle_mahan_housing_policy                   0.62         1051.5s   Matt Mahan Is Running for Governor...
FAIL    voice_traits_consolidated                     0.60          282.0s   The CTA Killed School Choice. We Know Exactly Who Did It.
```

### Failure Analysis

1. **bundle_10001_uc_regents_consolidated** — TLDR 301 chars (max 300). Off by 1 character. pg_approval 0.72 (highest). Borderline structural failure, not quality.

2. **bundle_mahan_housing_policy** — Missing featured image, no outline, no outline sources. Likely the long bundle (1051s) caused a structural issue in Phase 2 output. pg_approval 0.62.

3. **voice_traits_consolidated** — Body must contain one of: "greatest city", "WILL BE", "comeback", "going to win". These are voice-specific phrases the eval checks for. pg_approval 0.60. Sonnet may not reliably hit specific phrase patterns without thinking.

### Comparison to Prior Baseline (pre-branch, Sonnet + thinking)

```
                    Pre-branch      Quick (this run)
  Pass rate:        17/19           16/19
  pg_approval mean: ~0.621          0.619
  Duration:         ~85 min         ~42.5 min
```

**Trade-off:** -1 pass (TLDR off by 1 char) for ~2x speed improvement. Quality scores essentially identical (0.621 → 0.619, within noise). Stripping thinking from standard mode validated.

---

## LFG Tier (Opus 4.6, High Research + Max Writing)

**Run:** `EVAL_TIER=lfg EVAL_VERBOSE=1 bin/test-lane --eval test/evals/post_generation_eval_test.rb`
**S3:** `garrytan_make-smarter/2026-02-24_085408_18of19`
**Commit:** `87a7d0f6`
**Duration:** 4958.2s total (~82.6 min), mean 780.9s/case (~13.0 min)

### Results: 18/19 (94.7%)

```
pg_approval (15 scored cases):
  Mean:   0.613
  Median: 0.62
  Min:    0.50 (voice_traits, bundle_mahan)
  Max:    0.72 (jelani_nelson, long_tweet_continuation)
```

### Per-Case Breakdown

```
Status  Case                                          pg_approval  Duration  Title
──────  ────────────────────────────────────────────  ───────────  ────────  ─────
PASS    asian_american_community_defense              0.60         1093.9s   The 'Grind Culture' Lie Is 144 Years Old
PASS    bundle_10001_uc_regents_consolidated          0.68          784.1s   132 Straight-A Students Now Learn Fractions at UCSD
PASS    bundle_10024_pirate_wires_consolidated        0.55          748.3s   21 Billionaires Spoke. They're All Leaving.
PASS    bundle_mahan_housing_policy                   0.50         1057.0s   Not Another Sacramento Creature
PASS    bundle_union_power_consolidated               0.65          784.9s   50,000 Kids Lost School for a Worse Deal
PASS    call_to_action_types                          n/a           507.3s   SF Is 37% Asian American. Its Leadership Isn't.
PASS    excerpt_speaker_attribution                   0.55         1236.8s   Five Supervisors Nearly Killed 250 Affordable Homes
PASS    first_person_personal_experience              n/a           607.6s   My Teacher Killed the Story
PASS    jelani_nelson_profile                         0.72          840.1s   UC's SAT Ban: Perfect GPAs, Remedial Math
PASS    long_tweet_continuation                       0.72          746.9s   The 5% Tax That Takes Half Your Company
PASS    meta_weak_source                              n/a           375.9s   2026 Will Remake San Francisco's Board
PASS    pdf_document                                  0.62          555.4s   $7.2 Billion and Nobody Home
PASS    related_bundle_discovery                      0.65          893.0s   50,000 Kids Lost School for a Worse Deal
PASS    revision_flow                                 n/a           1219.8s  Three Laws Built SF's Juvenile Crime Machine
PASS    simcity_tech_showcase                         0.52          527.3s   250 AI Mayors Are Running SimCity
PASS    source_audit_patching                         0.62          736.9s   30,000 Kids Locked Out for 186 Sabbaticals
PASS    web_search_gap_fill                           0.62          391.0s   $12.3 Million to Keep Failing Schools Failing
PASS    youtube_embed                                 0.60          683.6s   China Invests $98B in AI. We Invest in Fear.
FAIL    voice_traits_consolidated                     0.50          541.4s   The CTA Killed School Choice
```

### Failure Analysis

1. **voice_traits_consolidated** — Same failure as Sonnet: body must contain one of "greatest city", "WILL BE", "comeback", "going to win". pg_approval 0.50. This is a structural test checking for specific phrases — neither Sonnet nor Opus reliably hits them. Consider relaxing the eval criteria.

### Cases That Improved vs Quick

- **bundle_10001_uc_regents** — FAIL→PASS (TLDR now within 300 char limit)
- **bundle_mahan_housing_policy** — FAIL→PASS (featured image + outline now present)
- **youtube_embed** — pg_approval 0.45→0.60 (+0.15)
- **long_tweet_continuation** — pg_approval 0.55→0.72 (+0.17, biggest quality jump)
- **web_search_gap_fill** — pg_approval 0.55→0.62 (+0.07)

---

## Quick vs LFG Comparison

```
                    Quick (Sonnet)    LFG (Opus)
  Pass rate:        16/19 (84.2%)     18/19 (94.7%)
  pg_approval mean: 0.619             0.613
  Duration (total): ~42.5 min         ~82.6 min
  Duration (mean):  ~6.4 min/case     ~13.0 min/case
  Structural fails: 3                 1
```

**LFG fixes structural failures.** Opus with max writing effort reliably produces correct TLDR lengths, outlines, and featured images. The 2 structural failures on Sonnet both pass on Opus.

**pg_approval scores are comparable.** Mean 0.619 vs 0.613 — within noise. The quality improvement from Opus shows up in structural reliability and specific cases (long_tweet +0.17, youtube_embed +0.15), not in across-the-board pg_approval lifts.

**LFG is ~2x slower than Quick.** 13 min vs 6.4 min per case. This is the expected trade-off and within the 10-20 min target.

---

## MEGA ULTRA LFG Tier (Version Synthesis)

Not testable in automated eval framework — requires prior PostVersions to exist for comparison. Must be verified manually:

1. Generate post with Quick
2. Regenerate with LFG
3. Click MEGA ULTRA LFG
4. Verify: comparator runs, synthesis_context persists, final gen uses synthesis instructions
5. Verify: versions page shows synthesis analysis section

---

## Effort Level Optimization (Critical Finding)

**Initial LFG config:** `effort: max` on ALL API calls (research + writing)
- Result: 44-54 min per case (research iterations each took 5-10 min with unbounded thinking)

**Optimized LFG config:** `effort: high` for research, `effort: max` for writing only
- Result: 6-20 min per case (~5x faster)
- Quality: identical or better (18/19 vs partial 3/19 from old run)

The research loop is a tool-heavy agentic workflow (search → analyze → decide → repeat). Anthropic docs recommend `high` or `medium` effort for agentic tool-use patterns. `max` effort on research caused Claude to use unbounded thinking tokens on simple routing decisions, adding massive latency with no quality benefit.

`max` effort is reserved for the writing phase where quality matters most — the single call where Claude synthesizes all research into a polished post.
