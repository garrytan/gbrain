# Writer Chat & Writer Workshop

Two tools for editing Garry's List posts with AI. Both run in Claude Code (or Conductor) and talk to the app via MCP tools or CLI.

**Writer Chat** (`/writer-chat`) is the conversational editor. Find a post, fact-check it, plan edits, execute them. Interactive, back-and-forth.

**Writer Workshop** (`/writer-workshop`) is the structured editorial review. Three-pass analysis (paragraph, section, whole-piece) with AI slop detection, source auditing, and a publish-readiness score. Think of it as a copy editor who reads every line.

## Prerequisites

- Claude Code running (standalone or via Conductor)
- Rails server running (`bin/dev` or Conductor manages this)
- MCP connected (`.mcp.json` is checked into the repo, auto-detected by Claude Code)
- One-time auth: `bin/gl login dev` (saves API key to `~/.garryslist/credentials/dev.key`)

**Verify it works:** In Claude Code, type:

```
Call mcp__garryslist__admin_stats with {"category": "content"}
```

If you get stats back, MCP is working. If not, restart Claude Code.

## Which Tool When

| Situation | Use |
|-----------|-----|
| "Fix broken links in this post" | `/writer-chat` |
| "Fact-check this draft before publish" | `/writer-chat` (has hybrid fact-check flow) |
| "Is this post ready to publish?" | `/writer-workshop` (gives a score) |
| "Deep editorial review, paragraph by paragraph" | `/writer-workshop` deep |
| "Quick sanity check" | `/writer-workshop` quick |
| "Generate a featured image" | `/writer-chat` (has image workshop flow) |
| "Change the writing voice" | `/writer-chat` (has voice/context tools) |

## Writer Chat

### Starting a session

```
/writer-chat
```

Or with a specific post:

```
/writer-chat SF Fined Him $50K
```

It finds the post, reads the draft, and reacts like an editor. Then you have a conversation. You can ask it to fact-check, plan edits, change the voice, generate images, or just discuss the piece.

### The fact-check flow

This is the most common use case. The flow:

1. **Read the post.** Claude reads the draft and reacts editorially.
2. **Extract claims.** It identifies every verifiable claim (statistics, dates, vote tallies, attributions) and triages them into high/medium/low risk.
3. **You review the triage.** Remove any claims that don't need checking.
4. **Search evidence.** Calls `search_evidence` which blasts Exa, Captain, Perplexity, and the internal article database in parallel (~10-15 seconds).
5. **Present findings.** Red (errors), yellow (needs attention), green (verified). Quotes the post, quotes the contradicting evidence, proposes fixes.
6. **Apply corrections.** Accepted changes compile into an edit plan that the Opus writer executes as a background job.

### The edit plan flow

Edit plans are the mechanism for making changes. You describe what you want, Claude structures it, and then Opus executes it:

1. `create_edit_plan` -- structures your editorial notes into a machine-readable plan
2. `execute_edit_plan` -- kicks off a background job (PostWriterJob) that applies the changes
3. `get_job_status` -- poll until complete (usually 1-5 minutes)
4. `view_draft` -- verify changes landed

You can also execute from the admin UI: go to the post's Writer Chat page and click Execute.

### Using over CLI instead of MCP

Every MCP tool is also available via `bin/gl`. This is useful when MCP isn't connected (e.g., running against staging or production).

```bash
# Against local dev
bin/gl call find_post '{"query": "SF Fined"}'
bin/gl call view_draft '{"post_id": 1632}'

# Against staging
bin/gl --staging-api call find_post '{"query": "SF Fined"}'
bin/gl --staging-api call execute_edit_plan '{"post_id": 1632}'

# Against production (read-only recommended)
bin/gl --prod-api call view_draft '{"post_id": 1632}'
```

The CLI has 55 tools, identical to MCP. Run `bin/gl --tools-json` to see them all.

### Environment setup for staging/production

```bash
# One-time login per environment
bin/gl login dev       # saves to ~/.garryslist/credentials/dev.key
bin/gl login staging   # retrieves key via fly ssh
bin/gl login prod      # retrieves key via fly ssh

# Switch MCP proxy target (requires Claude Code restart)
bin/gl mcp target staging
bin/gl mcp target dev
```

## Writer Workshop

### Starting a workshop

```
/writer-workshop
```

Or with a tier:

```
/writer-workshop deep post 1632
```

### The three tiers

**Quick (~5 min):** Whole-piece review only. Headline, thesis, arc, audience, length, voice, publish-readiness score. Good for a sanity check before hitting publish.

**Standard (~15 min):** Section-by-section analysis + whole-piece + full source audit (liveness check on all URLs) + comparative review against recent published posts. Good for most drafts.

**Deep (~30-40 min):** Everything. Paragraph-by-paragraph with AI slop detection and inline fact-checking, section structure, whole-piece assessment, source audit, headline workshop with 5 alternatives scored on accuracy/click/clarity/length, comparative review. Good for important posts.

### What it checks

**Paragraph pass (deep only):**
- Writing quality: tight or flabby? Logic holds? Sentence variety?
- AI slop detection: em dashes (zero tolerance), AI vocabulary (delve, crucial, robust...), throat-clearing openers (Furthermore, Moreover), copula avoidance ("serves as" when "is" works), rule of three, vague attributions, negative parallelisms
- Inline fact-check: verifiable claims get evidence-searched in batches
- Proposes rewrites with before/after for each issue

**Section pass:**
- Does each section earn its place?
- Internal logic: one clear point per section?
- Transitions between sections
- Length vs importance: is a 400-word section on a minor point?

**Source audit:**
- Unique source count and diversity
- Recency check (flags sources >6 months for current events)
- Credibility mix (news outlets vs advocacy vs press releases)
- Circular sourcing (GL citing GL)
- Liveness check: HEAD requests on every URL to verify they're still reachable

**Whole-piece review:**
- Headline vs body match
- Thesis clarity (states it explicitly)
- Arc: does it build to something?
- Audience: who is this for?
- Length: right for what it's saying?
- Voice: sounds like GL or generic AI?
- Publish readiness score: 1-10 with specific justification

### Example session

Here's what a deep workshop looks like on a real post (post 1632, "SF Fined Him $50K for Trimming His Own Trees"):

**Pass 1 found 3 issues:**

1. "until media pressure forced a different calculation" -- LLM hedge-speak. Fixed to: "until a reporter showed up."

2. "The broader pattern is consistent." -- throat-clearing opener that says nothing. The next sentence does the work. Deleted.

3. A media embed showing a machete op-ed screenshot that had nothing to do with tree fines. Cut it.

The workshop quoted every issue in context, explained why it was a problem, and proposed a specific fix. Clean paragraphs got a brief nod ("Paragraphs 4-6 are clean. Good sourcing, tight prose.") and moved on.

**Pass 2 found no section-level issues.** Arc was solid: personal story, structural explanation, systemic critique, reform proposal. Transitions natural.

**Source audit:** 7 sources from 5 domains, 5 live, 2 blocked (X.com returns 403 to HEAD requests, normal). One unsourced claim found (Little Free Library $1,402 fine) -- the workshop found the SF Chronicle source and recommended adding it.

**Pass 3 scored the piece 8/10.** The one thing keeping it from 9: almost everything comes from a single ABC7 report. A second primary source would elevate it from aggregation to original reporting.

**All 4 changes were applied** via `create_edit_plan` + `execute_edit_plan`, executed on staging as a background job, verified by re-reading the draft.

### Workshop reports

Reports are saved to `~/.garryslist/writer-plans/` with a machine-parseable score header:

```
~/.garryslist/writer-plans/1632-workshop-20260404-110700.md
```

The score header (`<!-- WORKSHOP_SCORE: 8 -->`) lets future workshops show trends: "Prior workshops: 6/10 (Mar 28), 7/10 (Mar 30). Trending up."

## Available tools (55 total)

Both `/writer-chat` and `/writer-workshop` use the same underlying MCP tools. The most relevant ones for editorial work:

| Tool | What it does |
|------|-------------|
| `find_post` | Search by ID, title, slug, or URL |
| `view_draft` | Read current title, subtitle, TLDR, body |
| `view_outline` | Article structure, sections, themes |
| `view_research` | Research briefing, key facts, sources |
| `search_evidence` | Parallel evidence search across Exa, Captain, Perplexity |
| `search_knowledge` | RAG search on GL knowledge base |
| `search_web` | Web search for current info |
| `create_edit_plan` | Structure editorial notes into executable plan |
| `execute_edit_plan` | Run the plan as a background job |
| `get_job_status` | Poll async job progress |
| `link_validate` | HEAD-check URLs for liveness |
| `run_fact_check` | Full server-side fact-check (legacy, 1-2 min) |
| `workshop_image` | Generate featured image concepts and images |
| `set_voice_context` | View/change writing voice and context |
| `compare_versions` | Version history and diffs |
| `query_database` | Read-only SQL for data questions |

Full list: `bin/gl --tools-json`
