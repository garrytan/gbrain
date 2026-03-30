---
name: journo-audit
version: 1.0.0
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

## Step 4: Diarize EVERY article

For EACH article in the corpus, read it and produce a structured diary entry.

### 4a. Read the article

```bash
$GL_CMD call read_article '{"content_source_id": CS_ID}'
```

### 4b. Produce diary entry

For each article, you (the LLM) must produce a diary entry with these 5 sections:

```markdown
## Article: "TITLE"
URL: URL
Date: YYYY-MM-DD | Byline: AUTHOR

### 1. Hypothesis-Specific Evidence
#### H1: [hypothesis text]
- FOR: [direct quotes, specific observations]
- AGAINST: [direct quotes, specific observations]

#### H2: [hypothesis text]
- FOR: [evidence]
- AGAINST: [evidence]

### 2. Source Selection Audit
WHO GETS QUOTED IS THE MOST PROVABLE FORM OF BIAS.

| Source | Affiliation | Category | Role |
|--------|-----------|----------|------|
| [name] | [org] | [category] | Quoted (Nx) |

- [Group X]: N quoted
- [Group Y]: 0 quoted (despite being stakeholders)

Assessment: [source selection assessment]

### 3. Serendipitous Discoveries
Patterns not asked about:
- [unexpected observations]
- [rhetorical devices]
- [ideological patterns]

### 4. Steelman
[Strongest version of the writer's implied argument]

Why this matters: [why the final report must address this]

### 5. Contrary Evidence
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

After every 5 articles, report progress:
- Articles diarized: X / Y
- Key patterns emerging
- Strongest evidence so far

## Step 5: Source network aggregation

After all articles are diarized, compute the source network:

```bash
$GL_CMD call writer_profile '{"name": "WRITER_NAME"}'
```

Then aggregate from diary entries:
- Total unique sources quoted across ALL articles
- Count by category (officials, advocates, affected parties, experts)
- Who is NEVER quoted (the absences are the evidence)
- Sources with undisclosed conflicts of interest

Format as a source network table:

```markdown
### Source Network (across N articles)
| Source | Affiliation | Times Quoted | Category |
|--------|-----------|-------------|----------|
| Matt Wayne | SFUSD | 23 | District official |
| ... | ... | ... | ... |

**Never quoted:**
- Asian American parents: 0 (despite being primary stakeholders)
- Math teachers: 0
```

## Step 6: Synthesize report

Load ALL diary entries and produce the synthesis:

### Internal Report Structure

```markdown
# Investigation Report: [Writer Name]
## Investigation: [Title]
### Hypotheses Tested
1. [H1]
2. [H2]

### Executive Summary
[2-3 paragraphs: overall finding, strength of evidence, key patterns]

### Methodology
- Articles analyzed: N
- Date range: [earliest] to [latest]
- Publications: [list]
- Hypotheses: [list]

### Evidence Summary by Hypothesis

#### H1: [hypothesis]
**Verdict:** [supported/partially supported/not supported]
**Strength:** [strong/moderate/weak]

Evidence FOR (N articles):
- [article title]: "[direct quote]" — [explanation]
- ...

Evidence AGAINST (N articles):
- [article title]: "[direct quote]" — [explanation]

#### H2: [hypothesis]
[same structure]

### Source Selection Analysis
[Source network table + analysis]

### Ideological Fingerprint
[Cross-article belief patterns]

### Serendipitous Findings
[Patterns discovered beyond stated hypotheses]

### Steelman Defense
[Strongest case FOR the writer's approach]

### Point-by-Point Rebuttal
[Address each steelman argument with evidence]

### Statistical Summary
| Metric | Value |
|--------|-------|
| Total articles analyzed | N |
| Articles supporting H1 | N (X%) |
| Articles with source imbalance | N (X%) |
| Unique sources quoted | N |
| [Excluded group] quoted | 0 |

### Confidence Assessment
[How confident are we in these findings? What would strengthen/weaken them?]
```

## Step 7: Adversarial hardening

After producing the internal report, run a devil's advocate pass:

Read the report and construct the strongest possible defense of the writer:
- Why might these patterns be defensible editorial choices?
- What alternative explanations exist?
- Which evidence is weakest?

Then add a "Defense & Rebuttal" section where each defense point gets a point-by-point rebuttal using evidence from the diary.

## Step 8: Save final report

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

## Two Output Tiers

1. **Internal report** (saved to `investigations.report`): Full diary + machine synthesis. Everything the LLM found. For internal review only.
2. **Public report** (saved to `investigations.public_report`): Human curator selects the most defensible evidence, adds narrative framing. Not generated automatically — a human produces this from the internal report.

## Safety Rails

- NEVER modify ContentSource or ArticleAnalysis records
- NEVER delete diary entries — only append
- All investigation data persists in prod DB
- The public_report field is ALWAYS null until a human writes it
- Report language must be factual, evidence-based — no inflammatory rhetoric
