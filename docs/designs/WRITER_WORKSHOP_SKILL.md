# Writer Workshop Skill

## Problem

Posts go from draft to published without a structured editorial review. The current `/writer-chat` skill can fact-check and apply edits, but it doesn't do what a great editor does: read the piece closely, react to it, and work through it systematically until it's publish-ready.

The fact-check workflow we just built (hybrid `search_evidence` MCP tool) proves the pattern: Claude Code is an Opus-class model that can extract claims, judge evidence, and have a conversation about corrections. That same pattern applies to writing quality, structure, and voice, not just facts.

## What "Writer Workshop" Is

A structured editorial review that works through a piece at three zoom levels, like a writing workshop. The editor (Claude Code) reads the piece, reacts, critiques, and proposes improvements at each level. The user accepts, rejects, or discusses each suggestion before moving on.

### Pass 1: Paragraph-by-paragraph

Go through every paragraph in order. For each one:

- **Quote it** in full
- **React:** Is the writing tight? Flabby? Is there a better word choice? Does the logic hold? Is there an AI tell (em dash overuse, rule of three, "tapestry of", etc.)?
- **Fact-check inline:** Any specific claims in this paragraph? Flag unsourced stats. Call `search_evidence` for suspicious claims right here, not in a separate phase.
- **Propose a rewrite** if there's a meaningful improvement. Show before/after.
- **AskUserQuestion:** Accept rewrite / Keep original / Discuss

This is the slow, careful pass. It catches word-level and sentence-level problems.

### Pass 2: Section-by-section

Zoom out. Look at each section (usually separated by subheadings or thematic shifts):

- Does this section earn its place? Could it be cut without losing the argument?
- Is the internal logic sound? Does the section make one clear point?
- Does it connect to the sections before and after? Are transitions working?
- Is the section the right length relative to its importance?
- Would reordering sections improve the piece?

Present section-level findings. Propose structural changes (reorder, cut, merge, expand).

### Pass 3: Whole-piece review

The 30,000-foot view:

- **Headline vs body:** Does the headline deliver on what the body promises? Would a reader feel misled?
- **Thesis clarity:** Can you state the thesis in one sentence? Is it obvious by paragraph 3?
- **Arc:** Does the piece build to something? Or does it just... stop?
- **Audience:** Who is this for? Does every paragraph serve that reader?
- **Length:** Is it the right length for what it's saying? Where does it drag?
- **Voice:** Does it sound like Garry's List? Or does it sound like generic AI output?
- **Publish readiness:** On a scale of 1-10, how ready is this to go live? What's the one thing that would move it from N to N+2?

### Output: Workshop Report

All findings persist to `~/.garryslist/writer-plans/{post_id}-workshop-{timestamp}.md` with:

```markdown
# Writer Workshop: {Post Title}
Post ID: {id} | Date: {date} | Publish Readiness: {N}/10

## Paragraph Pass
{Per-paragraph findings, accepted/rejected decisions}

## Section Pass
{Structural observations, reorder proposals}

## Whole-Piece Pass
{Headline, thesis, arc, audience, length, voice assessment}

## Accepted Changes
{Numbered list of changes the user approved}

## Proposed Edit Plan
{Ready-to-execute edit plan for create_edit_plan}
```

## How It Connects to Existing Infrastructure

- Uses `mcp__garryslist__view_draft` to read the post
- Uses `mcp__garryslist__search_evidence` for inline fact-checking during paragraph pass
- Uses `mcp__garryslist__search_knowledge` and `search_web` for research gaps
- Uses `mcp__garryslist__create_edit_plan` to apply accepted changes
- Uses AskUserQuestion at every decision point
- Writes to `~/.garryslist/writer-plans/` for persistence

No new Rails code needed. This is pure skill-file work.

## Invocation

Either as a mode within `/writer-chat`:
```
/writer-chat workshop this post
/writer-chat make this publish-ready
```

Or as a standalone skill:
```
/writer-workshop [post query]
```

Standalone is probably better. `/writer-chat` is for quick edits and conversations. `/writer-workshop` is the full editorial review, like the difference between a quick proofread and a workshop session.

## Related Ideas

### Editorial Plan Mode

When `/writer-workshop` starts, it creates a persistent editorial plan file (like `/plan-ceo-review` creates a plan). This tracks:

- What passes have been completed
- What changes were accepted/rejected
- What's left to do before publish
- A "publish readiness" score that updates as issues are resolved

This lets the user leave mid-workshop and come back later. The plan file is the state.

### AI Slop Detection Pass

A focused sub-pass during the paragraph review that specifically looks for signs of AI-generated writing:

- Em dash overuse (the #1 tell)
- Rule of three lists ("X, Y, and Z" patterns)
- Promotional superlatives ("groundbreaking", "transformative")
- Vague attributions ("experts say", "many believe")
- Inflated symbolism ("a tapestry of", "a beacon of")
- Conjunctive phrase pileup ("Furthermore", "Moreover", "Additionally")
- Negative parallelisms ("not just X but Y")

The `/humanizer` skill already has this list. Could reference or invoke it inline.

### Comparative Review

Before publishing, compare this post to the 3-5 most recent published posts:

- Is the quality consistent? Or is this a step down?
- Is the voice consistent? (Same writer model, same prompt, but tone can drift)
- Is the length appropriate relative to similar topics?
- Are there any contradictions with recently published posts? (The cross-article consistency check we just built handles the fact side, but voice/quality consistency is different)

### Source Audit Pass

Beyond fact-checking individual claims, review the sourcing holistically:

- How many unique sources? Is it relying too heavily on one outlet?
- Are sources recent enough? (A 2024 source for a 2026 story might be stale)
- Are sources credible? (Known advocacy orgs vs news outlets)
- Is the source diversity appropriate? (Only SF Chronicle, or multiple outlets?)
- Any circular sourcing? (GL citing GL, which we now detect)

### Headline Workshop

Specifically for the headline, subtitle, and TLDR:

- Generate 5 alternative headlines
- Score each on: accuracy, click-worthiness, clarity, length
- Test: would you click this in a feed? Would you share it?
- Does the subtitle add context or just repeat the headline?
- Is the TLDR actually a TLDR or a full summary?
