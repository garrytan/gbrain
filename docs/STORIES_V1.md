# Related Bundles & Stories — Plan

## North Star Vision

Inspired by Ezra Klein's original vision for Vox: use digital persistence to build continuously-updated knowledge resources that let people come in midstream. Vox's "card stacks" failed because maintaining them required unsustainable editorial effort, and discovery relied on inline yellow highlights nobody clicked. AI changes both constraints — maintenance is automated, and a chat agent handles discovery contextually.

The goal: Posts remain the atomic unit (one ContentBundle → one Post). Above Posts, **Stories** are living documents that synthesize across posts — pointed, manifesto-style narratives about specific issues. Not dry Wikipedia explainers, but sharp accounts of what's happening and why it matters:

> Asian grandparents murdered on the street while the DA calls it a "temper tantrum." Kids who can't take algebra because someone decided math is racist. Families priced out while we build no housing and call it environmentalism.

That's the tone. Stories name the harm. They're written for newcomers but don't pull punches.

### Vox Lessons (What to Avoid)

- **Card stacks required manual maintenance.** AI auto-generates and auto-updates Stories.
- **Discovery was wrong.** Inline highlights failed. Our chat agent surfaces Stories contextually.
- **Over-modeling killed iteration.** Vox built complex card/stack/highlight infrastructure. We're not sure Stories are the right abstraction yet — so we validate with a v0.5 that requires no new models.
- **Don't assume we know the right UX.** Ship the simplest version, see if the grouping signal is real, then invest.

---

## Architecture: Three Layers

```
Channel       — broad topic ("SF Housing", "Criminal Justice")
  Story       — specific developing narrative ("2026 Sunset Rezoning Fight")
    Post      — atomic unit (one ContentBundle → one Post)
```

**Key behaviors:**
- A Post can belong to **multiple Stories** (many-to-many). A tweet about anti-Asian violence and DA recall connects to both.
- A Channel can have **orphan Posts** with no Story. One post about a topic doesn't need a Story wrapper — it's just a post in that channel.
- Stories **evolve and spawn sub-stories.** A broad "DA Failures" story might spawn "Anti-Asian Violence Under Boudin" as events develop. Sub-stories can grow into their own top-level Stories.
- Not every post needs a Story. Stories emerge organically when enough related content accumulates.

---

## Phased Approach

### v0.5: Related Bundle Lookup (No New Models)

**The hypothesis we're testing:** rejected bundles contain valuable signal that can enrich post generation and promote content that wasn't individually post-worthy.

**What it does:**
1. When a new bundle is evaluated as **worthy** by PostWorthinessEvaluator
2. Query for related **rejected** bundles via embedding similarity
3. Feed related bundles (up to 3-4) as additional context to PostGenerationService
4. Re-evaluate each related rejected bundle: "This was rejected alone, but it's related to [worthy topic]. Is it post-worthy as part of this developing story?"
5. If yes, generate posts for the promoted bundles too

**No new models.** No Story table. No schema changes beyond maybe a `promoted_at` timestamp on ContentBundle to track bundles that got re-evaluated. One new query, one prompt tweak.

**This validates:**
- Is embedding similarity good enough to find meaningful related bundles?
- Do promoted rejected bundles produce good posts?
- Does the multi-bundle context actually improve post quality?

If yes → invest in Stories (v1). If no → we learn cheaply.

**Prerequisite: RAG quality.** This entire feature leans on good embedding similarity. Our RAG pipeline is likely underoptimized for this use case. Before or alongside v0.5, we should audit and improve:
- What gets embedded (full bundle JSON is noisy — engagement stats, author bios dilute signal)
- Embedding granularity (one embedding per bundle? per tweet? per summary?)
- Similarity thresholds (what cosine distance means "related" vs "noise"?)

See "RAG Optimization" section below.

### v1: Stories

**Only build this after v0.5 proves the grouping signal is real.** Stories are a big idea — another level of indirection — and we want to be sure before committing.

**Data Model:**

```
Story
  belongs_to :channel
  has_and_belongs_to_many :posts  (many-to-many — a post can appear in multiple stories)
  has_many :content_bundles       (all bundles feeding this story, worthy or not)

  # Content fields
  title          — e.g. "The 2026 Sunset District Rezoning Fight"
  tldr           — 2-3 sentences, sharp and pointed
  body           — manifesto-style narrative (ActionText)
  timeline_data  — structured JSON of events with post links

  # Lifecycle
  primary        — boolean, is this the featured story for its channel?
  generated_at   — when the content was last regenerated
  status         — draft / published / archived
  parent_story   — self-referential FK for sub-stories
```

**How Stories work:**

1. **Creation:** When a worthy bundle arrives, the system asks: "Does this belong to an existing Story?" (embedding similarity against Story summaries). If no match → no Story created yet (it's just an orphan post in the channel). If a cluster of related posts accumulates, a Story gets created.
2. **Updates:** When a new Post is published in a Story, the Story's content auto-regenerates (TLDR, narrative, timeline). Full regen with a "locked" flag if admin has hand-edited.
3. **Sub-stories:** A Story can spawn children. The system detects when a cluster of posts within a Story form their own sub-narrative. Sub-stories can be promoted to top-level.
4. **Posts in multiple Stories:** A post about anti-Asian violence during Chesa Boudin's tenure belongs to both "DA Recall" and "Anti-Asian Violence in SF."

**UX Flow:**

```
"Our Issues" (top-level nav)
  └── Grid of Channels, sorted by relevance to user
       └── Each shows primary Story summary card
            └── Click through to Channel detail:
                 ├── Primary Story (TLDR + narrative + timeline)
                 ├── Other Stories in this channel
                 └── Orphan Posts (no story yet)
```

**Tone guidance:** Stories are NOT neutral explainers. They're pointed narratives in Garry's voice — they name specific harms, specific failures, specific people. Written for newcomers but with conviction. The manifesto section is the template.

---

## RAG Optimization (Parallel Workstream)

The related-bundle feature is only as good as our embedding similarity. Current RAG was built for chat search, not bundle-to-bundle matching. Low-hanging fruit to investigate:

1. **What gets embedded matters.** Full ContentBundleFormatter JSON includes engagement stats, author bios, timestamps — noise for similarity matching. A generated summary ("Garry criticizes SF supervisor for blocking Sunset rezoning") would embed much better.

2. **Bundle-level embeddings.** Currently we embed ContentChunks (text fragments). For bundle matching, we might want a single embedding per bundle representing its core topic. Could be generated from a one-line LLM summary.

3. **Similarity threshold tuning.** What cosine distance means "same story" vs. "same channel but different topic"? Need to test empirically with real bundle data.

4. **Recency weighting.** A rejected bundle from yesterday is more likely related to today's worthy bundle than one from 3 months ago. Factor time proximity into the ranking.

5. **Channel as pre-filter.** Even with good embeddings, narrowing the search to the same channel (or related channels) avoids false matches. Requires classifying bundles by channel — cheap addition to the worthiness evaluator.

---

## How It All Connects

```
Tweets arrive via X Sync
        ↓
Bundles created → worthiness evaluated
        ↓
[v0.5] Worthy bundle finds related rejected bundles
        ↓
Posts generated for worthy + promoted rejected bundles
  (each classified by channel)
        ↓
[v1] Posts accumulate in channels → Stories emerge
        ↓
Stories surface on "Our Issues" page and in chat
```

v0.5 feeds v1 — more posts (from promoted rejected bundles) means richer Stories with more timeline events. But v0.5 delivers standalone value even if we never build Stories.

---

## Open Questions

1. **Bundle embedding strategy.** Embed full formatted content, a generated summary, or both? Summary is cleaner for matching but loses detail.

2. **Re-evaluation prompt.** When re-evaluating a rejected bundle in context: "This content was previously evaluated as not individually noteworthy. However, it's related to [worthy bundle topic]. In the context of this developing story, would this content add value as its own post?" — needs prompt engineering.

3. **Channel classification on bundles.** Currently channels only assigned to Posts. For v0.5, we could skip this and rely purely on embedding similarity. For v1, we need it. Options: add to worthiness evaluator tool schema, or run ChannelClassificationService separately.

4. **Story boundary detection.** When is something the same Story vs. a related-but-different Story? Embedding similarity helps but needs a threshold. Getting this wrong means either too many tiny Stories or one mega-Story per channel.

5. **Sub-story spawning.** When does a cluster of posts within a Story become its own sub-story? Manual (admin action) or automatic (detected via clustering)?

6. **Asset deduplication.** Multiple bundles may reference the same tweet or article. Tell the prompt to handle it, or pre-dedup in the formatter?

7. **Promoted bundle lifecycle.** Once a rejected bundle is promoted and gets a post, mark it so it's not re-promoted. A `promoted_at` timestamp on ContentBundle.

---

## Sequencing

1. **v0.5** — Related bundle lookup (embedding search for rejected bundles → feed to post generation → optional re-evaluation + promotion). No new models.
2. **RAG optimization** — audit embeddings, add bundle-level summaries, tune thresholds. Parallel with v0.5.
3. **v1** — Story model + generation + "Our Issues" page. Only after v0.5 validates the signal.
4. **v1.1** — Chat agent integration (SearchKnowledgeTool returns Story context). Post-to-Story linking in UI.
5. **v1.2** — Sub-stories, multi-story posts, Story spawning/splitting.
6. **v2** — Personalized Story ranking, admin editing with lock, Story archival lifecycle.