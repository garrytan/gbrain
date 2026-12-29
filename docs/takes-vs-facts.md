# Takes vs Facts — Architectural Distinction

gbrain has two epistemological storage layers that serve different purposes.
**Never conflate them.**

## Takes (cold storage — `takes` table)

The epistemological layer. WHO believes WHAT, with confidence weight and time.

- **Source:** Extracted from brain pages (markdown) by LLM analysis
- **Scope:** Multi-holder — captures beliefs from *any* speaker, not just the brain owner
- **Kinds:** `take` (opinion), `fact` (verifiable), `bet` (prediction), `hunch` (intuition)
- **Lifecycle:** Cold storage, retrospective. Updated when pages change or re-extraction runs.
- **Scale:** 100K+ rows across thousands of holders in a mature brain

**Example takes:**
- `holder=people/alice-example kind=bet` "AI will replace 50% of coding by 2030" (w=0.75)
- `holder=people/bob-example kind=take` "widget-co has strong retention" (w=0.80)
- `holder=world kind=fact` "acme-example raised a Series C" (w=1.0)
- `holder=brain kind=hunch` "alice-example has a hero/rescuer pattern" (w=0.70)

**Query surface:** `gbrain takes list`, `gbrain takes search`, `gbrain takes search --semantic`, `gbrain think`

Take vectors (used by `takes search --semantic` and the `think` vector stream)
are kept current by `gbrain embed --stale`, which the cycle's embed phase runs:
it embeds every active take that has no vector, whose claim changed since it
was embedded, or whose vector came from another embedding model. Each vector
records the model and the claim text it was computed from. Takes on deleted
pages or archived sources are skipped. `gbrain takes embed` runs the same pass
on its own; `gbrain takes embed --dry-run` shows the pending provider work
without making calls.

To stop automatic take embedding, run `gbrain config set takes.auto_embed false`
(or set `GBRAIN_EMBED_TAKES=0` for one process; the variable wins over the
config key). `gbrain takes embed` keeps working when it is off.

`gbrain migrate embeddings` moves take vectors with the rest of the brain: the
plan counts stale takes, a width change resizes `takes.embedding`, the re-embed
drain refills it, and the run does not complete while takes are still stale.
`gbrain doctor` reports takes and facts without a current-model vector in the
`fact_take_vectors` check ([verification runbook](GBRAIN_VERIFY.md#5a-fact-and-take-vectors)).
Until take vectors exist, `think` falls back to keyword-only takes retrieval and
`takes search --semantic` simply reports no semantic matches.

## Facts (hot memory — `facts` table)

Personal knowledge from the brain owner's conversations. Real-time capture.

- **Source:** Extracted per-turn from conversation by the facts hook (Haiku)
- **Scope:** Single-user — only the brain owner's stated knowledge
- **Kinds:** `event`, `preference`, `commitment`, `belief`, `fact`, `idea`
  (`idea` is extractor/DB-only — the frozen `remember` verb enum stays at five,
  per `docs/protocol/MEMORY_VERBS_v1.md`)
- **Lifecycle:** Hot storage, real-time. Captured as conversations happen.
- **Bridge:** none by itself. A fact becomes a take only when you or your agent writes one

**Example facts:**
- `kind=event` "I have a meeting with alice-example tomorrow"
- `kind=preference` "I don't drink coffee"
- `kind=commitment` "We decided to move the offsite to March"
- `kind=belief` "I think the market is overheated"

**Query surface:** `gbrain recall`, MCP `_meta.brain_hot_memory`

## The Category Error

**Never dump takes into the facts table.** Takes include other people's attributed
beliefs (a partner's assessment of a company, an investor's view on markets, a
founder's revenue claims). These are NOT the brain owner's personal facts.

**Never dump facts into the takes table without transformation.** Facts are
scoped to what the owner said in conversation. A take needs a holder, a weight
and a date, so write it as a take (`takes_add`) instead of copying the fact.

## The Bridge

Earlier versions had a nightly `consolidate` step that turned facts into takes and
ended the older facts of a group. It could end a fact that was still true, so it
is gone. Facts and takes it already wrote stay. `consolidated_at` and
`consolidated_into` still name the take a fact became.

A take it wrote is in the database only, so the page's `## Takes` section doesn't
list it. Saving or rebuilding the page keeps it all the same. When a row of the
section has its number, that row is stored and the older take moves to the next
free number. To remove one, list it in the section once, save, and take the row
out again.

To replace an old fact, say which one: `remember` with `replaces: "<fact_id>"` and
`valid_from`. A fact an earlier version ended is still saved:
`gbrain recall <page> --include-expired --json` shows it with its end date
(`valid_until`). If it is still true, save it again.

## Production Extraction Data

Full takes extraction on a ~100K-page brain (measured 2026-05-10):
- **Model:** Azure GPT-5.5 (ties Opus quality at 1/8th cost — $0.033 vs $0.260/page)
- **Result:** 100,720 takes from 28,256 on-disk pages, $361.49, 83 errors (0.3%)
- **Breakdown:** 70,960 takes / 24,342 facts / 2,875 bets / 2,649 hunches
- **Holders:** 6,239 unique holders
- **Cross-modal eval:** 6.8/10 overall (GPT-5.5 + Opus 4.6 scored independently)

### Eval Dimensions

| Dimension | Score | Notes |
|-----------|-------|-------|
| Accuracy | 7.5 | Claims faithfully represent sources |
| Attribution | 6.5 | Holder/subject confusion is the top issue |
| Weight calibration | 7.0 | Good range usage, some false precision |
| Kind classification | 6.5 | Occasional fact/take misclassification |
| Signal density | 6.5 | Some trivial extractions pass through |

### Key Learnings for Extraction Prompts

1. **Holder ≠ subject.** "alice-example has a hero/rescuer pattern" → holder=brain, NOT people/alice-example
2. **Atomic claims.** Split compound claims into separate rows
3. **Amplification ≠ endorsement.** Retweet-only → max weight 0.55
4. **Self-reported ≠ verified.** "Reports 7 figures" → holder=person, weight=0.75, NOT world/1.0
5. **No false precision.** Use 0.05 increments (0.35, 0.55, 0.75), not 0.74 or 0.82
6. **"So what" test.** Skip Twitter handles, follower counts, obvious metadata

## Owner-holder canonicalization

"The brain owner" defaults to the holder string **`self`** (the value earlier
versions stamped when they promoted the owner's hot facts into cold takes), while extraction often records owner takes under `people/<owner>`,
`<owner>`, or an alias of the owner's person page. Trusted local callers
(calibration, `lsd` / `brainstorm`, `think`, `doctor`, and `gbrain takes
scorecard|calibration|journal --who self`) resolve the owner through
`resolveOwnerHolders` (`src/core/owner-holder.ts`): explicit non-`self`
override > `emotional_weight.user_holder` config > `ownerIdentity(engine)` /
`access.owner_member` > `self`, aggregating the canonical owner slug, `self`,
its person basename, and unique non-shared aliases of the owner page. Remote
callers never query `ownerIdentity(engine)` and stay scoped to configured
`emotional_weight.user_holder` or `self`. Takes attributed to `brain`
(AI-inferred) or other people (e.g. `people/bob-example`) stay separate.
