# News Bias V2: Investigation Pipeline

> From "is this writer biased?" to a defensible, evidence-traced report.

## The Problem

V1 built the analysis engine: 20 violation categories, figure sentiments, implied beliefs, sourcing analysis, spider charts. WriterProfileService computes averages. Good for dashboards. Useless for proving bias.

"Average bias score of -15" doesn't prove anti-Asian sentiment. You need to read every article, take hypothesis-specific notes with direct quotes, and synthesize a report where every claim traces to a specific article and quote.

## The Solution: Diarization

Three new Claude Code skills form a bias investigation pipeline:

```
/journo-extract-all                  /journo-audit
    │                                     │
    ▼                                     ▼
Build complete corpus ──────────► Diarize every article
  Web search (Exa)                   against hypotheses
  Captain full-text                       │
  Firecrawl scraping                      ▼
  Writer bio research              Per-article diary
    │                              (quotes, evidence,
    ▼                               for/against)
  ContentSource records                   │
  ArticleBiasAnalysis                     ▼
  Writer + Publication links        Synthesize report
                                  (patterns, stats,
                                   evidence chains)
                                         │
                                         ▼
                                  Investigation record
                                  (prod DB, permanent)
```

## Methodology: Diarization over Aggregation

The existing WriterProfileService computes averages (avg bias score, avg quality). That's useful for dashboards but useless for proving bias.

The diarization approach reads every article individually and takes hypothesis-specific notes with direct quotes. The final report is a synthesis of the diary, not an aggregation of scores. Every claim traces to a specific article and quote.

### Expanded Diary Entry Format (5 Dimensions per Article)

Each article gets a diary entry with these sections:

1. **Hypothesis-Specific Evidence** — FOR/AGAINST each hypothesis with direct quotes
2. **Source Selection Audit** — who gets quoted, who doesn't, stakeholder analysis
3. **Serendipitous Discoveries** — patterns the investigator didn't ask about
4. **Steelman** — strongest version of the writer's implied argument
5. **Contrary Evidence** — evidence that contradicts our hypotheses

### Source Selection as the #1 Audit Vector

Who gets quoted is a massive point of power. When a journalist consistently excludes a group from being quoted, that's provable, countable bias.

The diarizer:
- Counts every quoted source across ALL articles
- Categorizes by affiliation, demographics, ideological position
- Tracks who is NEVER quoted (the absences are the evidence)
- Flags sources with undisclosed ideological stakes
- Aggregates: "47 sources quoted across 21 articles. 0 Asian American. 23 district officials."

### Serendipity Mode

Beyond stated hypotheses, surface:
- Recurring rhetorical devices (passive voice, unnamed sources)
- Ideological patterns the investigator didn't ask about
- Connections to broader narratives
- Unexplained editorial choices

### Steelman the Opposition

For each article, construct the STRONGEST version of the writer's argument. The final report becomes unassailable because it addresses the best counterarguments.

### Contrary Evidence Tracking

A report that acknowledges counter-evidence is 10x more credible than one that cherry-picks.

### Adversarial Report Hardening

After diarization produces the internal report, a devil's advocate pass constructs the strongest possible defense of the writer. Final report includes both prosecution and defense with point-by-point rebuttal.

## Data Model

### Investigation Table

```ruby
create_table :investigations do |t|
  t.references :writer, foreign_key: true
  t.references :publication, foreign_key: true
  t.references :created_by, foreign_key: { to_table: :users }
  t.string :title, null: false
  t.string :status, default: "draft"  # draft → collecting → diarizing → synthesizing → complete
  t.jsonb :hypotheses, default: []     # ["anti-Asian bias", "anti-meritocracy"]
  t.jsonb :diary, default: []          # Array of per-article diary entries
  t.text :report                       # Synthesized internal report (markdown)
  t.text :public_report                # Human-curated public version
  t.jsonb :metadata, default: {}       # corpus_stats, cost, timing
  t.string :session_id                 # GL_SESSION ID for audit trail
  t.timestamps
end
```

### Writer Ideological Fingerprint

JSONB column on Writer model storing persistent cross-article belief map:
- `equity_vs_merit`: -1.0 (equity-first) to +1.0 (merit-first)
- `collective_vs_individual`: -1.0 (collective) to +1.0 (individual)
- `institutional_vs_personal`: -1.0 (institutional trust) to +1.0 (personal agency)
- `structural_vs_agency`: -1.0 (structural barriers) to +1.0 (personal agency)

Updated incrementally as articles are analyzed. Queryable: "show me all writers who believe meritocracy is inequitable."

Computed by `WriterFingerprintService` — requires MIN_ARTICLES (3) for meaningful fingerprint.

### Source Network (No New Column)

Queries existing `sourcing_analysis` JSONB on ArticleAnalysis (already contains `quoted_sources` array). `SourceNetworkService` aggregates at writer level.

## New CLI Tools

| Tool | Name | Purpose | Write? |
|------|------|---------|--------|
| CorpusSearchTool | `corpus_search` | Search Captain/Exa for articles by a writer (external, not our DB) | No |
| IngestUrlTool | `ingest_url` | Fetch URL via UrlContentFetcher, create ContentSource | Yes (prod) |
| ReadArticleTool | `read_article` | Read full article text + analysis data in one call | No |

`poll_job` was dropped — use existing `inspect_jobs` with `action=job_detail`.

**Running against production** (required for real investigations, since Captain API keys and the article corpus live on prod):

```bash
# Prerequisites (one-time)
bin/gl login prod                           # Authenticate (auto-retrieves key via fly ssh)

# Search production Captain datasets for a writer's articles
bin/gl --prod-api call corpus_search '{"writer_name": "Jill Tucker", "datasets": "bay_area"}'

# Ingest URLs into production (triggers ArticleBiasAnalysisJob)
bin/gl --prod-api --allow-writes call ingest_url '{"url": "https://sfchronicle.com/..."}'

# Read analyzed articles from production
bin/gl --prod-api call read_article '{"content_source_id": 123}'

# Monitor ingestion jobs
bin/gl --prod-api call inspect_jobs '{"action": "failed", "limit": 10}'
```

## New Services

### SourceNetworkService

Aggregates `sourcing_analysis.quoted_sources` across all ArticleAnalysis records for a writer. Produces:
- `quoted_sources`: [{name, affiliation, count}] sorted by frequency
- `missing_sources`: [{perspective, count}] sorted by frequency
- `one_sided_count` / `one_sided_pct`

### WriterFingerprintService

Computes ideological fingerprint from `implied_beliefs` across articles. Four axes using keyword signal matching. Supports both `compute` (read-only) and `compute!` (persist to writer record).

## Skills

### `/journo-extract-all` — Corpus Builder

1. Research writer biography (web search, Wikipedia)
2. Map career (publications, date ranges, beat)
3. Search Captain datasets for all articles
4. Search Exa for articles Captain missed
5. Ingest each URL via `ingest_url`
6. Ensure ArticleBiasAnalysisJob runs for each
7. Report corpus completeness

### `/journo-audit` — Investigation Orchestrator

1. Take writer + hypotheses
2. Create Investigation record (prod DB)
3. Load corpus (all analyzed articles)
4. For EVERY article: read full text + analysis, LLM diarizes against hypotheses
5. Save structured diary entries
6. Aggregate source network
7. Synthesize final report
8. Adversarial hardening pass
9. Save to Investigation record

### Resumability

Long investigations may exceed session limits. The diary JSONB persists per-article entries in prod DB. On resume, `/journo-audit` checks which articles already have diary entries and skips them.

## Two Output Tiers

1. **Internal**: Full diary + machine synthesis. Everything the LLM found.
2. **Public**: Human curator selects defensible evidence, adds narrative framing. The pipeline produces internal; a human produces public.

## Cost Model

- Captain search: ~$0.01/call
- Exa search: ~$0.01/call
- Article ingestion (Firecrawl): ~$0.005/article
- Bias analysis (Haiku+Sonnet): ~$0.05-0.15/article
- Diarization (Opus): ~$0.20-0.50/article
- Final synthesis (Opus): ~$1-3
- Adversarial hardening: ~$1-2

**Cold start (ingest + analyze + diarize 100 articles): ~$40-75**
**Warm start (articles already analyzed): ~$20-50**
**200 articles: $80-150**

## What V1 Already Built (Reuse, Don't Rebuild)

| Existing | Path | How V2 Uses It |
|----------|------|---------------|
| CaptainService.search() | app/services/captain_service.rb | corpus_search wraps this |
| UrlContentFetcher.fetch() | app/services/url_content_fetcher.rb | ingest_url wraps this |
| ArticleBiasAnalysisJob | app/jobs/article_bias_analysis_job.rb | Triggered after ingestion |
| ArticleBiasAnalyzer (2-pass) | app/services/article_bias_analyzer.rb | Analysis data for diarization |
| Writer.find_or_create_by_name | app/models/writer.rb | Corpus builder uses this |
| Publication.find_by_domain | app/models/publication.rb | Link articles to publications |
| WriterProfileService | app/services/writer_profile_service.rb | Overview stats in report |
| WebSearchTool (Exa) | app/services/chat_tools/web_search_tool.rb | Find articles Captain missed |
| ContentSource | app/models/content_source.rb | All articles stored here |
| ArticleAnalysis | app/models/article_analysis.rb | Per-article analysis data |

## File Map

```
# Migration
db/migrate/20260328204602_create_investigations_and_add_ideological_fingerprint_to_writers.rb

# Model
app/models/investigation.rb

# ChatTools
app/services/chat_tools/corpus_search_tool.rb
app/services/chat_tools/ingest_url_tool.rb
app/services/chat_tools/read_article_tool.rb

# Services
app/services/source_network_service.rb
app/services/writer_fingerprint_service.rb

# Skills
.claude/skills/journo-extract-all/SKILL.md
.claude/skills/journo-audit/SKILL.md

# Tests
test/models/investigation_test.rb
test/services/chat_tools/corpus_search_tool_test.rb
test/services/chat_tools/ingest_url_tool_test.rb
test/services/chat_tools/read_article_tool_test.rb
test/services/source_network_service_test.rb
test/services/writer_fingerprint_service_test.rb

# Registration
lib/gl/tool_runner.rb (corpus_search, ingest_url, read_article added)
```

## NOT in Scope

- Continuous corpus monitoring (cron job for ambient ingestion)
- Cross-writer pattern detection (editorial culture vs individual bias)
- Comparative analysis (writer vs writer, outlet vs outlet)
- Temporal trending (how coverage changed over time)
- PDF export for public reports
- Inter-rater reliability (multiple LLM judges)
- Real-time monitoring / automated beat tracking
- LinkedIn/Crustdata integration for writer bio
