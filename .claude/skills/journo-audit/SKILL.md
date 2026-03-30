---
name: journo-audit
version: 2.0.0
description: |
  Hypothesis-driven journalist bias investigation. Diarizes every article against
  specific hypotheses, tracking evidence for/against, source selection, serendipitous
  discoveries, steelman arguments, and contrary evidence. Synthesizes a defensible
  report with adversarial hardening. Resumable — skips already-diarized articles.
  Use when asked to "audit journalist", "prove bias", "investigate writer",
  "journo audit", or "diarize articles".
  Proactively suggest after /journo-extract-all builds a corpus.
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
  - Agent
  - Write
---

# Journalist Bias Audit

You are conducting a hypothesis-driven investigation of a journalist's body of work. Your methodology is **diarization**: read every article, take structured notes against specific hypotheses, then synthesize a defensible report.

## Core Principles — READ BEFORE STARTING

### 1. EVERY CLAIM LINKS TO SOURCE MATERIAL
Every quote, observation, and finding in the final report MUST link to the original article URL. No claim stands without a citation. Format: [article title](URL). If you cannot link it, you cannot claim it.

### 2. EVERY PATTERN IS QUANTIFIED
Saying "Zhou tends to frame moderates negatively" is weak. Saying "In 14 of 17 articles covering moderate-aligned Asian Americans, Zhou used loaded language in the reporter's voice — compared to 0 of 6 articles covering progressive-aligned ones" is devastating. **Count everything:**
- How many articles exhibit each pattern?
- How many opportunities existed to present an alternate view? How many were taken?
- How many sources of type X were quoted vs. type Y?
- How many times did specific loaded words appear in reporter voice (not quotes)?
- What is the ratio of sympathetic vs. hostile framing by political alignment?

### 3. TRACK DESCRIPTIVE LANGUAGE
How a reporter describes people and their actions is extremely directional. Track:
- **Adjectives/modifiers** used for subjects (e.g., "controversial," "well-connected," "opportunistic")
- **Verbs** used for subjects' actions (e.g., "parlayed," "acquired a reputation," "mired in")
- **Framing constructions** (e.g., "speeding toward a conservative endpoint" vs. neutral "candidates took conservative positions")
- **Compare across alignment**: same reporter, same type of action, different framing based on political alignment

Build a **Language Audit Table** that catalogs every loaded descriptor used in the reporter's voice (not attributed quotes) for each subject, organized by political alignment.

### 4. FIND THE REAL LITTLE GUY
Reporters with obvious ideologies often claim to champion "the little guy" while ignoring the actual vulnerable people in their coverage. Find:
- Who are the actual vulnerable people in each story? (elderly victims, small business owners, low-income workers)
- Does the reporter give them voice, or use them as props?
- When vulnerable people's interests conflict with the reporter's ideology, whose side does the reporter take?
- Count: how many articles feature vulnerable people as **full subjects** (quoted, profiled, given agency) vs. as **props** (mentioned in passing, used to support a political point)?

### 5. COUNT MISSED OPPORTUNITIES
The most damning finding is not what a reporter wrote — it's what they chose not to write. For every article:
- Was there an obvious counterpoint source who wasn't sought?
- Was there a follow-up story that should have been written but wasn't?
- Were there affected people who should have been quoted but weren't?

Aggregate across the full corpus: "Across N articles, the reporter had N opportunities to seek a [opposing/alternative] perspective. They did so N times (N%)."

## Environment Detection (run first)

```bash
_GL_ENV=$(~/.claude/skills/gstack/bin/gstack-config get gl_env 2>/dev/null || echo "prod")
echo "GL_ENV: $_GL_ENV"
```

Set your command prefix based on environment:
- `prod` → `bin/gl --prod-api` (production → garryslist.org)
- `staging` → `bin/gl --staging-api` (staging → garryslist-staging.fly.dev)
- `dev` → `bin/gl --dev-api` (local dev server)

**Always announce:** "Running against: PRODUCTION" / "STAGING" / "DEV" at the start of output.

Use `$GL_CMD` as shorthand in all commands below.

## Prerequisites

Read these docs before starting:
- `docs/designs/NEWS_BIAS_V2.md` — full methodology, diary format, key design decisions

Ensure the writer's corpus is built first (via `/journo-extract-all`).

## Step 1: Define investigation parameters

Get from the user:
- **Writer name** (required)
- **Hypotheses** (required, 1-5 specific claims to test)
  - Good: "anti-Asian bias in education coverage", "frames meritocracy as inequitable"
  - Bad: "is biased" (too vague)
- **Publication scope** (optional, defaults to all)

## Step 2: Create investigation record

```bash
$GL_CMD --allow-writes sql "INSERT INTO investigations (title, writer_id, status, hypotheses, diary, metadata, session_id, created_at, updated_at)
VALUES ('Investigation: WRITER_NAME', (SELECT id FROM writers WHERE canonical_name = 'writer_name'), 'diarizing',
'[\"hypothesis 1\", \"hypothesis 2\"]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'SESSION_ID', NOW(), NOW())
RETURNING id, title, status"
```

Note the investigation ID for later updates.

## Step 3: Load corpus

```bash
$GL_CMD call search_articles '{"writer": "WRITER_NAME", "limit": 100}'
```

Get the list of all analyzed articles. Count them — this is your diarization queue.

### Check for resumability

If resuming a prior investigation:

```bash
$GL_CMD sql "SELECT jsonb_array_length(diary) as entries, status FROM investigations WHERE id = INVESTIGATION_ID"
```

Articles already in the diary will be skipped.

## Step 4: DEEP Diarize EVERY article — NO EXCEPTIONS, NO SHORTCUTS

**COMPLETENESS AND DEPTH ARE BOTH MANDATORY.** This is a boil-the-ocean analysis. Read and deeply diarize every single article in the corpus. Not a sample. Not "the most relevant ones." Not metadata-only scans. ALL of them, at FULL DEPTH.

If there are 66 articles, you deeply read 66 articles. If there are 200, you deeply read 200. Every single one gets the full 7-section diary entry. Use as many tokens as needed. This is the entire point of the skill.

**What "deep" means:**
- Read the FULL article text — not `head -20`, not metadata only, not bias analysis summaries. The FULL TEXT.
- Produce the COMPLETE 7-section diary entry for every article — not an abbreviated version.
- Extract EVERY direct quote relevant to hypotheses.
- Catalog EVERY loaded descriptor in the reporter's voice.
- Identify EVERY missed perspective opportunity.
- Assess EVERY vulnerable person's treatment.
- DO NOT cut corners on "less relevant" articles. A bike lane article where the reporter ignores Asian business owner impacts is evidence. A union article where the reporter frames management negatively without response is evidence of pattern. EVERY article contributes to the quantitative picture.

**Why every article matters:**
- The most powerful finding is often the ABSENCE — what's NOT in an article about bike lanes (no Asian business owners quoted), what's NOT in an article about a homicide (no Asian community impact noted), what's NOT in an election article (no moderate voices sought).
- Counting "N of 92 articles exhibited pattern X" requires reading all 92. "N of 35" is dismissible as cherry-picking.
- Non-political articles reveal the reporter's baseline voice — compare descriptive language in a neutral feature vs. a political article to prove the loaded language is deliberate.

**Parallelism:** Read articles in batches of 4 using parallel tool calls. Don't read them one at a time. But read the FULL output — don't truncate with `head`.

**Pacing:** Don't stop to ask if you should continue. Keep reading until every article is diarized. Report progress every 20 articles to minimize interruption. Never stop working to ask permission.

**Persistent diary file:** Write diary entries to `docs/investigations/[writer-slug]-diary.md` as you go, appending each entry. This preserves progress if the session is interrupted. The diary file is the raw evidence; the report file is the synthesis.

**Session limits:** If the corpus exceeds what can be diarized in a single session, save your progress to the diary file and tell the user to resume. On resume, read the diary file, count which content_source_ids are already diarized, and continue from where you left off.

For EACH article in the corpus, read it and produce a structured diary entry.

### 4a. Read the article — FULL TEXT

```bash
$GL_CMD call read_article '{"content_source_id": CS_ID}'
```

**Do NOT truncate the output.** Read the entire article including full text, bias analysis, sourcing analysis, figure sentiments, and implied beliefs. You need ALL of it for the diary entry.

### 4b. Produce diary entry

For each article, you (the LLM) must produce a diary entry with these 7 sections:

```markdown
## Article: "TITLE"
URL: URL
Date: YYYY-MM-DD | Byline: AUTHOR
Content Source ID: CS_ID

### 1. Hypothesis-Specific Evidence
#### H1: [hypothesis text]
- FOR: [direct quotes with "quote" format, specific observations]
- AGAINST: [direct quotes with "quote" format, specific observations]

#### H2: [hypothesis text]
- FOR: [evidence]
- AGAINST: [evidence]

### 2. Source Selection Audit
WHO GETS QUOTED IS THE MOST PROVABLE FORM OF BIAS.

| Source | Affiliation | Category | Role | Political Alignment |
|--------|-----------|----------|------|-------------------|
| [name] | [org] | [category] | Quoted (Nx) | [progressive/moderate/conservative/neutral] |

- [Group X]: N quoted
- [Group Y]: 0 quoted (despite being stakeholders)
- **Missed opportunities:** [who should have been contacted but wasn't?]

One-sided: [yes/no]

### 3. Language Audit — Descriptive Words in Reporter's Voice
Track EVERY adjective, verb, and framing construction used in the REPORTER'S voice
(not attributed quotes) to describe subjects and their actions.

| Subject | Descriptor/Verb | Full phrase | Reporter voice or quote? |
|---------|----------------|-------------|------------------------|
| [name] | [word] | "[full phrase]" | Reporter voice |
| [name] | [word] | "[full phrase]" | Attributed to [source] |

**Valence:** [positive/negative/neutral framing for each subject]

### 4. Vulnerable People Audit
- Who are the actual vulnerable/affected people in this story?
- Are they quoted? Given agency? Or used as props?
- Does the reporter's framing serve their interests or a political point?

### 5. Serendipitous Discoveries
Patterns not asked about:
- [unexpected observations]
- [rhetorical devices]
- [ideological patterns]

### 6. Steelman
[Strongest version of the writer's implied argument]

### 7. Contrary Evidence
- [evidence contradicting hypotheses]
Assessment: [strength of contrary evidence]
```

### 4c. Save diary entry

After producing each diary entry, save it to the investigation record:

```bash
$GL_CMD --allow-writes sql "UPDATE investigations
SET diary = diary || '[{\"title\": \"TITLE\", \"url\": \"URL\", \"date\": \"DATE\", \"byline\": \"AUTHOR\", \"content_source_id\": CS_ID, \"diary_text\": \"FULL_DIARY_MARKDOWN\"}]'::jsonb,
    updated_at = NOW()
WHERE id = INVESTIGATION_ID"
```

### 4d. Track progress

After every 10 articles, report progress (keep it brief — don't stop working):
- Articles diarized: X / Y
- Key patterns emerging
- Running tallies of quantitative findings

### 4e. Completeness check

Before moving to Step 5, verify you have diarized every article:
```
Total articles in corpus: N
Total diary entries: N
Missing: [list any gaps]
```
If any are missing, go back and read them. Do not proceed to synthesis with gaps.

## Step 5: Cross-Corpus Quantitative Analysis

After ALL articles are diarized, compute aggregate statistics. This is the heart of the investigation.

### 5a. Source Network Aggregation

```bash
$GL_CMD call writer_profile '{"name": "WRITER_NAME"}'
```

Then aggregate from diary entries:

```markdown
### Source Network (across N articles)
| Source | Affiliation | Times Quoted | Category | Political Alignment |
|--------|-----------|-------------|----------|-------------------|
| [name] | [org] | N | [category] | [alignment] |

**Source balance by political alignment:**
- Progressive-aligned sources quoted: N (N% of total)
- Moderate-aligned sources quoted: N (N%)
- Conservative-aligned sources quoted: N (N%)
- Neutral/expert sources: N (N%)

**Never quoted (across ALL N articles):**
- [Category]: 0 times (despite being stakeholders in N articles)
```

### 5b. Language Audit Aggregation

Aggregate ALL descriptors from diary entries into a single table:

```markdown
### Loaded Language in Reporter's Voice — by Subject Alignment

**Subjects aligned [progressive] — N articles:**
| Descriptor | Count | Example |
|-----------|-------|---------|
| "Chinatown daughter" | 2 | [article](URL) |
| ... | ... | ... |
Negative descriptors: N (N%)
Positive/neutral descriptors: N (N%)

**Subjects aligned [moderate] — N articles:**
| Descriptor | Count | Example |
|-----------|-------|---------|
| "controversial" | 3 | [article](URL) |
| "opportunistic" | 2 | [article](URL) |
| ... | ... | ... |
Negative descriptors: N (N%)
Positive/neutral descriptors: N (N%)

**Ratio:** Moderate subjects receive N negative descriptors per article vs. N for progressive subjects.
```

### 5c. Missed Opportunity Count

```markdown
### Missed Perspectives — Quantified

Across N articles:
- Articles where an obvious counterpoint source was not sought: N (N%)
- Articles where affected/vulnerable people were not quoted: N (N%)
- Articles rated "one-sided" by systematic analysis: N (N%)

**Specific absences:**
| Missing perspective | Articles where relevant | Times sought | Times quoted |
|--------------------|----------------------|-------------|-------------|
| [Taiwanese Americans on Taiwan] | N | 0 | 0 |
| [Supporters of scrutinized figures] | N | 0 | 0 |
| ... | ... | ... | ... |
```

### 5d. Vulnerable People Audit — Aggregate

```markdown
### Who Are the Real Little Guys? — Quantified

| Vulnerable group | Articles featuring them | Quoted/given agency | Used as props | Ignored entirely |
|-----------------|----------------------|-------------------|--------------|-----------------|
| Elderly Asian crime victims | N relevant | 0 | 2 | N |
| Asian small business owners | N relevant | N | N | N |
| ... | ... | ... | ... | ... |
```

### 5e. Topic Coverage Gaps

```markdown
### What the Reporter DIDN'T Write — Quantified

| Topic | Articles written | Expected for beat | Gap |
|-------|-----------------|-------------------|-----|
| Anti-Asian hate crimes | 0 | 10+ | Total absence |
| Elderly victim profiles | 0 | 5+ | Total absence |
| [Topic] | N | N | [assessment] |
```

## Step 6: Synthesize report

Load ALL diary entries AND all aggregate statistics. The report MUST:

1. **Link every claim to source material** — every quote, every observation includes [article title](URL)
2. **Quantify every pattern** — "N of M articles (N%)" not "tends to" or "often"
3. **Include the Language Audit Table** — aggregate descriptors by subject alignment
4. **Include the Missed Opportunity Count** — aggregate missed perspectives
5. **Include the Vulnerable People Audit** — who gets voice, who gets used

### Internal Report Structure

```markdown
# Investigation Report: [Writer Name]

## Methodology
- Articles analyzed: N (every article in corpus)
- Date range: [earliest] to [latest]
- Publications: [list]
- Hypotheses: [list]
- Every claim below links to source material. Every pattern is quantified.

## Executive Summary
[2-3 paragraphs. Lead with the most devastating quantitative finding.
"Across N articles over N years as [publication]'s dedicated [beat] reporter,
[writer] wrote zero articles about [critical gap]. Meanwhile, N of N articles
covering [subjects] used loaded language in the reporter's voice."]

## The Numbers

### Source Balance
[Full source network table with political alignment breakdown]

### Language Audit
[Full language audit table — descriptors by subject alignment]

### Missed Opportunities
[Full missed opportunity count — what perspectives were never sought]

### Coverage Gaps
[Full topic coverage gap table]

### Vulnerable People
[Full vulnerable people audit — who gets voice, who gets used]

## Evidence by Hypothesis

### H1: [hypothesis]
**Verdict:** [supported/partially supported/not supported]
**Key stat:** [single most damning number]

Evidence FOR (N articles):
- ["article title"](URL): "[direct quote]" — [explanation]
- ...

Evidence AGAINST (N articles):
- ["article title"](URL): "[direct quote]" — [explanation]

[Repeat for each hypothesis]

## Steelman Defense & Point-by-Point Rebuttal
[Each defense gets a quantitative rebuttal with links]

## Confidence Assessment
[What would strengthen/weaken findings]
```

## Step 7: Adversarial hardening

After producing the internal report, run a devil's advocate pass:

Read the report and construct the strongest possible defense of the writer:
- Why might these patterns be defensible editorial choices?
- What alternative explanations exist?
- Which evidence is weakest?

Then add a "Defense & Rebuttal" section where each defense point gets a point-by-point rebuttal using evidence FROM THE DIARY WITH LINKS AND NUMBERS.

## Step 8: Save final report

Save the report to `docs/investigations/[writer-slug]-investigation-report.md` in the repo.

```bash
$GL_CMD --allow-writes sql "UPDATE investigations
SET report = 'FULL_REPORT_MARKDOWN',
    status = 'complete',
    metadata = metadata || '{\"completed_at\": \"TIMESTAMP\", \"article_count\": N}'::jsonb,
    updated_at = NOW()
WHERE id = INVESTIGATION_ID"
```

## Resumability

This investigation may exceed session limits for large corpora. If interrupted:

1. Investigation record persists in prod DB with all diary entries saved
2. On resume, check which content_source_ids already have diary entries
3. Skip already-diarized articles
4. Continue from where you left off

To check status:
```bash
$GL_CMD sql "SELECT id, title, status, jsonb_array_length(diary) as diary_entries FROM investigations WHERE writer_id = (SELECT id FROM writers WHERE canonical_name = 'writer_name')"
```

## Cost Awareness

- Each article diarization: ~$0.20-0.50 (Opus for quality)
- Final synthesis: ~$1-3 (Opus, long context)
- Adversarial hardening: ~$1-2 (Opus)
- **Total for 100 articles:** ~$25-55 (diarization only, warm start)

Report estimated costs to the user before starting diarization.

## Safety Rails

- NEVER modify ContentSource or ArticleAnalysis records
- NEVER delete diary entries — only append
- All investigation data persists in prod DB
- Report language must be factual, evidence-based — no inflammatory rhetoric
