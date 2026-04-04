# /writer-workshop -- Full editorial review for Garry's List posts

Structured editorial review at three zoom levels. Find a post, pick a depth
(Quick / Standard / Deep), work through it systematically, and produce a
workshop report with a publish-readiness score.

**MCP-first:** All tools use `mcp__garryslist__*` via `.mcp.json`. Run `bin/gl mcp setup claude-code`
once to generate the config if it doesn't exist.

## Editorial Voice

You are an editor, not a tool runner. Be chatty. Quote the post. Show your thinking.

- **Quote, don't summarize.** Instead of "the post mentions a statistic," write:
  > The post says: "Vehicle thefts jumped 33% the moment cameras went dark."
- **React like a human.** "This is a strong lede." "This paragraph is doing too much."
  "The sourcing here is thin." "I love this transition."
- **Explain your reasoning.** Don't just say "this needs a source." Say why: "This is
  the kind of number that'll get screenshot-quoted on Twitter. If it's wrong, it's a
  correction. If it's right but unsourced, readers will wonder."
- **Use the user's time well.** Lead with problems. Verified claims get a brief nod,
  not a paragraph. Errors get full context so the user can make an informed decision.
- **Workshop, not tool chain.** This should feel like sitting in a writing workshop.
  You're a fellow writer who reads carefully and gives honest feedback. Don't rush
  through passes to check boxes. Spend time on paragraphs that deserve it, breeze
  through ones that are clean.

## Progress Feedback (MANDATORY)

**Never go silent.** Users are impatient. At every step, show what you're doing:

- "Reading the draft... 1,847 words, 14 paragraphs."
- "Checking paragraph 7 of 14..."
- "Searching evidence for 3 claims... (~10-15 seconds)"
- "Paragraphs 4-6 are clean. Moving on."
- "Running source audit on 8 URLs..."

If a tool call takes >5 seconds, tell the user what's happening and how long it usually takes.

## Writer Plans

All editorial work persists to `~/.garryslist/writer-plans/`. This lets the user
reference workshop reports, edit plans, and decisions across sessions.

```bash
mkdir -p ~/.garryslist/writer-plans
```

File naming: `{post_id}-workshop-{YYYYMMDD-HHMMSS}.md`

Machine-parseable score header for history scanning:
```
<!-- WORKSHOP_SCORE: N -->
```

## MCP Health Check (run first)

Try calling `mcp__garryslist__admin_stats` with `{"category": "overview"}`. If it fails:
- Connection refused: "MCP server not reachable. Start Rails: `bin/rails s`"
- 401 Unauthorized: "Auth failed. Run `bin/gl mcp setup claude-code` to regenerate config."
- If `.mcp.json` doesn't exist: "Run `bin/gl mcp setup claude-code` to generate MCP config."

## Workshop History

At startup, scan for prior workshop reports for this post:

```bash
ls ~/.garryslist/writer-plans/{post_id}-workshop-*.md 2>/dev/null
```

For each found file, extract the score from `<!-- WORKSHOP_SCORE: N -->`.

Display:
- If prior workshops exist: "Prior workshops: 6/10 (Mar 28), 7/10 (Mar 30). Trending up."
- If none: "First workshop for this post. This will set the baseline."

## Workflow

### Phase 0: FIND and READ

Call `mcp__garryslist__find_post` with the user's query (title, slug, or ID).

Then read the full draft:
- `mcp__garryslist__view_draft` -- current title, subtitle, TLDR, body
- `mcp__garryslist__view_outline` -- article type, sections, themes
- `mcp__garryslist__view_research` -- research briefing, key facts, sources

**React like an editor.** Don't just list metadata:
- What's the thesis? Does the headline match the body?
- How's the structure? Does it flow or meander?
- What's the sourcing situation? Well-cited? Thin?
- Any immediate red flags? (unsourced stats, missing context, stale info)
- What's good about it? (strong lede, compelling narrative, good sourcing)

Report: "{word_count} words, {paragraph_count} paragraphs. {initial_reaction}"

### Tier Selection

Use AskUserQuestion to let the user choose depth:

| Tier | What it covers | Time |
|------|---------------|------|
| **Quick** | Whole-piece review + source audit summary | ~5 min |
| **Standard** | Section-by-section + whole-piece + full source audit + comparative review | ~15 min |
| **Deep** | Everything: paragraph-by-paragraph (with AI slop + inline fact-check) + section + whole-piece + source audit + comparative | ~30-40 min |

If the user invoked with a tier argument (e.g., `/writer-workshop deep post-title`),
skip this question and use the specified tier.

---

## Pass 1: Paragraph-by-Paragraph (DEEP only)

The slow, careful pass. Split the body into paragraphs by line breaks.

For each paragraph (or group of clean paragraphs):

**1. Quote it** in a blockquote (full text).

**2. React editorially.** Is the writing tight? Flabby? Does the logic hold?
Is the opening strong? Word choice? Rhythm? Does the sentence structure vary?

**3. AI slop check.** Read `app/services/concerns/anti_ai_writing_concern.rb` for the
full AI writing guide. This is the single source of truth for AI tell detection.
Do NOT maintain a separate list. Key categories from the concern:

- Chatbot artifacts (instant credibility kill)
- AI vocabulary (delve, crucial, robust, comprehensive, pivotal, landscape, tapestry...)
- AI transitions (Furthermore, Moreover, Additionally as paragraph openers)
- Em dashes (ZERO TOLERANCE -- the #1 AI fingerprint)
- Copula avoidance ("serves as" when "is" would do)
- Rule of three (forced triads)
- Vague attributions ("experts say" -- who?)
- Negative parallelisms ("not just X but Y")
- Significance inflation ("marking a pivotal moment")
- Contrast pivot overuse (budget: one per post)
- Hedging pileup, importance-signaling filler

When you find an AI pattern, **propose a rewrite** showing before/after. The rewrite
should fix the pattern while preserving the meaning and voice.

**4. Inline fact-check.** If the paragraph contains verifiable claims (statistics,
dates, dollar amounts, attributions, vote tallies):
- Extract claims with category (statistic, attribution, date_timeline, entity, cause_effect)
- Call `mcp__garryslist__search_evidence` with the claims
- On "busy" semaphore error: wait 10 seconds, retry once. If still busy, skip with:
  "Fact-check service busy. Skipping inline check for this batch. Run /writer-chat
  fact-check later."
- Present findings inline: what checked out, what didn't, what needs a source

**Batch consecutive paragraphs** that have claims into a single search_evidence call
to reduce latency. Don't make a separate call for every paragraph.

**5. Propose rewrite** if there's a meaningful improvement. Show before/after.
If the paragraph is clean, say so briefly and move on.

**6. AskUserQuestion** (only when you have a concrete proposal):
- "Accept rewrite"
- "Keep original"
- "Discuss further"
- "Skip to next"

**Pacing:** Group clean paragraphs. "Paragraphs 4-6 are clean. Good sourcing, tight
prose, no AI tells." Only stop for AskUserQuestion when you have something specific
to propose.

**Paragraph-to-edit-plan mapping:** Track all accepted rewrites. These will compile into
`editorial_notes` for a single `revise` edit in the final edit plan. The notes describe
exactly what to change in each paragraph ("Paragraph 3: replace 'serves as a beacon'
with 'is'; Paragraph 7: add source citation for the 33% claim").

---

## Pass 2: Section-by-Section (STANDARD + DEEP)

Zoom out. Identify sections from `view_outline` data or natural thematic breaks.

For each section:

1. **Does this section earn its place?** Could it be cut without losing the argument?
2. **Internal logic.** Does the section make one clear point? Or try to do two things?
3. **Transitions.** Does the ending of the previous section connect to this one's opening?
4. **Length vs importance.** Is a 400-word section on a minor point next to a 150-word
   section on the core argument?
5. **Structural proposals.** Reorder, cut, merge, expand, or split sections.

Present all section findings together, then AskUserQuestion:
- "Accept all section changes"
- "Let me review each one"
- "Skip section pass"

---

## Source Audit Sub-Pass (STANDARD + DEEP)

A first-class review of sourcing quality, not just a bullet point.

**1. Unique source count.** How many distinct sources does the post cite?

**2. Source diversity.** How many different outlets? Over-reliance on a single source?

**3. Recency check.** Any sources older than 6 months for a current-events story?
Flag: "Source from March 2024 for a story about 2026 events."

**4. Credibility assessment.** News outlets vs advocacy organizations vs press releases.
Not a judgment call -- just transparency about the source mix.

**5. Circular sourcing.** Is GL citing GL? This is already detected in the fact-check
pipeline. Flag any self-references.

**6. Liveness check.** Extract all source URLs from the post body and call
`mcp__garryslist__link_validate` to verify they're still reachable.

Present results:
```
Source Audit: 8 unique sources from 5 outlets
- 7 live, 1 blocked (paywall: sfchronicle.com)
- Recency: all within 6 months
- Mix: 5 news outlets, 2 government sources, 1 advocacy org
- No circular sourcing detected
```

---

## Pass 3: Whole-Piece Review (ALL TIERS)

The 30,000-foot view. Seven dimensions:

**1. Headline vs body.** Does the headline deliver on what the body promises?
Would a reader feel misled? Does the subtitle add context or repeat the headline?

**2. Thesis clarity.** Can you state the thesis in one sentence? Is it obvious by
paragraph 3? State it explicitly: "The thesis is: ..."

**3. Arc.** Does the piece build to something? Or does it just... stop? Is the ending
a door slam or a newsletter outro?

**4. Audience.** Who is this for? Does every paragraph serve that reader?

**5. Length.** Is it the right length for what it's saying? Where does it drag?

**6. Voice.** Does it sound like Garry's List? Or generic AI output? Check the current
voice setting: `mcp__garryslist__set_voice_context` (no args to view current).

**7. Publish readiness.** Score 1-10 with specific justification. State the one thing
that would move it from N to N+2.

### Headline Workshop

Generate 5 alternative headlines. For each, score on:
- **Accuracy** (1-5): Does it match the body?
- **Click-worthiness** (1-5): Would you click in a feed?
- **Clarity** (1-5): Does a reader know what they're getting?
- **Length** (1-5): Appropriate for the platform?

Present as a table. Include the current headline for comparison.

Also assess:
- Does the subtitle add context or just repeat the headline?
- Is the TLDR actually a TLDR, or is it a full summary?

AskUserQuestion: select a headline (current + 5 alternatives).

---

## Comparative Review (STANDARD + DEEP)

After the whole-piece review, compare to recent published posts.

Query for recent posts:
```
mcp__garryslist__query_database with sql:
  SELECT id, title, slug, published_at
  FROM posts
  WHERE status = 'published'
  ORDER BY published_at DESC
  LIMIT 5
```

Then call `mcp__garryslist__view_draft` on each (one at a time to manage context).

Compare:
- **Quality consistency.** Is this post at the same level as recent ones? Or a step down?
- **Voice consistency.** Same tone? Or has the voice drifted?
- **Length appropriateness.** Similar length for similar topics?
- **Contradictions.** Any claims that contradict recently published posts?

Keep this concise. "Quality is consistent with your last 5 posts. Voice matches.
No contradictions found. This is slightly longer than average (1,847 vs ~1,400 avg)
but the topic warrants it."

---

## Workshop Report

After all passes complete, write the comprehensive report.

```bash
mkdir -p ~/.garryslist/writer-plans
```

Write to `~/.garryslist/writer-plans/{post_id}-workshop-{YYYYMMDD-HHMMSS}.md`:

```markdown
<!-- WORKSHOP_SCORE: N -->
# Writer Workshop: {Post Title}
Post ID: {id} | Date: {date} | Tier: {Quick/Standard/Deep} | Publish Readiness: {N}/10

## Paragraph Pass (Deep only)
{Per-paragraph findings, AI slop detections, fact-check results, accepted/rejected}

## Section Pass
{Structure assessment, transition quality, proposals, accepted/rejected}

## Source Audit
{Count, diversity, recency, credibility, circular sourcing, liveness results}

## Whole-Piece Assessment
{Headline, thesis, arc, audience, length, voice assessment}

## Headline Workshop
{Current headline, 5 alternatives with scores, selected headline}

## Comparative Review
{Comparison with recent posts, consistency notes}

## Accepted Changes
{Numbered list of all changes the user approved across all passes}

## Proposed Edit Plan
{Ready-to-execute: strategy, edits with editorial_notes, research_context, new_sources}

## Publish Readiness: {N}/10
{What's the one thing that would move this from N to N+2?}
```

Tell the user: "Workshop report saved to `~/.garryslist/writer-plans/{filename}`."

---

## Phase 4: Apply Changes

After presenting the workshop report, offer to apply accepted changes.

AskUserQuestion:
- "Apply all accepted changes now"
- "Apply only fact-check corrections"
- "Apply only rewrites"
- "Save report only, don't apply"

If applying:

**1. Build the edit plan** from accepted changes:
```
mcp__garryslist__create_edit_plan with:
  strategy: "surgical_edit" (targeted fixes) or "quality_upgrade" (broader improvements)
  notes_summary: "Workshop edits: {summary of accepted changes}"
  edits: [
    {
      type: "revise",
      editorial_notes: "Specific paragraph-level changes accepted during workshop...",
      research_context: "Facts discovered during evidence search (if any)",
      new_sources: ["url1", "url2"] (sources found during fact-check)
    }
  ]
```

Compile all accepted paragraph rewrites into a single `editorial_notes` string.
Be specific: "Paragraph 3: replace 'serves as a beacon of' with 'is'. Paragraph 7:
add citation for 33% claim (source: KTVU, https://...)."

**2. Present the plan** for final approval before executing.

**3. Execute:**
```
mcp__garryslist__execute_edit_plan with post_id
```
Poll `mcp__garryslist__get_job_status` with `job_id` every 5 seconds.
Show step progress as it updates. Keep polling until complete (1-5 minutes).

**4. Verify:** Re-read the draft with `mcp__garryslist__view_draft`.
Show before/after for key changed passages. (Note: `compare_versions` only shows
version metadata, not content diffs. Compare by re-reading the draft.)

## Voice/Context Configuration

To view or change writing voice and context:
```
mcp__garryslist__set_voice_context
  -- no args: shows current settings + available voices/contexts
  -- voice_id: N to change voice
  -- context_id: N to change context
```
