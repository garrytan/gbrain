# How to Make AI Agents Actually Understand Your Data

### Thin Harness, Fat Skills

## The New Kind of Investigation

You suspect foreign money is flowing into California state races through a network of shell LLCs.

The public data exists. Campaign finance filings, LLC registrations, donor addresses, committee transfers. Millions of records across dozens of tables. A forensic accountant could query this database. They could even write good SQL. What they cannot do is read 40,000 transaction records, hold the full graph in working memory, and notice that the same registered agent appears on 17 different LLCs that all made maximum contributions to the same five candidates within a 72-hour window three days before a filing deadline.

An LLM can. Not because it's smarter than the accountant, but because it can read every record, maintain context across thousands of data points, and recognize patterns at a scale that human cognition physically cannot sustain.

But only if it understands the data model.

If the agent doesn't know that `amount_cents` is in cents, it reports a $54,800 contribution as $548. If it doesn't know `donor_name` is free text (not a foreign key to a persons table), it tries to JOIN and gets zero results. If it doesn't know that LLC registrations use `agent_address` while campaign filings use `contributor_address`, it misses the connection that blows the case open.

The bottleneck is not the model's intelligence. The bottleneck is whether the model understands your schema. This document describes an architecture for solving that problem. We call it **Thin Harness, Fat Skills**.

Here is what an investigation looks like when the agent understands the data:

```
Phase 1: Pull the thread
  gl call search_filings '{"committee": "Californians for Progress PAC"}'
  → 847 transactions, $2.3M total, 2022-2026

Phase 2: Map the donor network
  gl sql "SELECT d.donor_name, d.donor_address, d.employer,
    COUNT(*) as contributions, SUM(d.amount_cents)/100 as total_usd,
    array_agg(DISTINCT c.committee_name) as committees
    FROM contributions d JOIN committees c ON c.id = d.committee_id
    WHERE d.committee_id IN (SELECT id FROM committees
      WHERE committee_name ILIKE '%progress%')
    GROUP BY d.donor_name, d.donor_address, d.employer
    HAVING COUNT(*) > 3 ORDER BY total_usd DESC"
  → 23 repeat donors. 9 share the same registered agent address.

Phase 3: LLM diarizes each donor entity
  For each of the 23 donors, the agent reads:
  - Every filing they appear on (amounts, dates, committees)
  - LLC registration records (formation date, registered agent, address)
  - Cross-references with other states (Nevada, Delaware, Wyoming)

  The agent doesn't just count. It READS each record and writes structured notes:

    ENTITY: "Golden Bay Ventures LLC"
    FORMED: 2024-01-15 (3 months before primary filing deadline)
    AGENT: Pacific Corporate Services, 1234 Market St SF
    CONTRIBUTIONS: $54,800 across 5 committees in 72-hour burst
    PATTERN: Same agent as "Bay Innovation Partners LLC" and
             "Pacific Growth Holdings LLC" — all formed within 2 weeks
    FLAG: Contribution dates cluster around filing deadlines.
          No business activity found. No website. No employees.
          Address is a virtual office mailbox service.

Phase 4: Graph analysis
  gl sql "SELECT agent_name, agent_address,
    COUNT(DISTINCT llc_id) as llc_count,
    SUM(total_contributed_cents)/100 as total_through_network
    FROM llc_registrations lr
    JOIN contributions d ON d.donor_name = lr.llc_name
    GROUP BY agent_name, agent_address
    HAVING COUNT(DISTINCT llc_id) > 2
    ORDER BY total_through_network DESC"
  → One registered agent controls 17 LLCs.
    Combined contributions: $892,000.
    All formed within a 6-week window.
    All contributing to the same 5 candidates.

Phase 5: Synthesis
  The agent produces a structured report:
  - Network diagram (agent → LLCs → committees → candidates)
  - Timeline showing formation dates vs contribution dates vs filing deadlines
  - Per-entity diarization with evidence trail
  - Comparison to known straw donor patterns from DOJ enforcement actions
  - Confidence assessment and gaps in evidence
```

A team of forensic accountants doing this takes weeks. An experienced analyst who knows the data model, armed with an LLM and the right tools, does it in an afternoon.

The analyst can do this because the agent understands the data model. It knows that `donor_name` on contributions is a free-text field (not a FK), that `amount_cents` is in cents not dollars, that committee IDs link across filing periods, that LLC registration data uses a different schema than campaign filings, and that the `agent_address` field has 40 different representations of the same physical address that need fuzzy matching.

The agent knows all of this because someone documented it. Not in a wiki that goes stale. Inside the code, enforced by CI, readable by machines.

That's what Thin Harness, Fat Skills is for.

---

## Three Layers, One Principle

Most people building AI agent tooling make the scaffolding thick and the tools thin. They build elaborate CLI frameworks, agent SDKs, protocol adapters. Then the tools themselves are afterthoughts... thin wrappers around raw SQL or API calls with no validation, no context, no domain knowledge.

This is backwards. The scaffolding should be trivially thin. All the intelligence should live inside the application itself, in tested, versioned classes that work in web apps, CLI tools, background jobs, and AI agent calls without modification.

**Thin harness, fat skills.**

```
┌─────────────────────────────────────────────────────────┐
│  AI Agent (orchestration layer)                          │
│                                                          │
│  Skills tell the agent HOW TO THINK, not how to execute  │
│  "Read schema docs → pick domain → build SQL → execute"  │
│                                                          │
│  Reads: docs/schema/*.md, model annotations              │
│  Calls: gl sql, gl schema, gl call ...                   │
│  Logs:  session transcripts for self-improvement         │
└──────────────┬──────────────────────────────┬────────────┘
               │                              │
               ▼                              ▼
┌──────────────────────┐    ┌─────────────────────────────┐
│  Thin Harness (CLI)  │    │  Static Docs (schema refs)  │
│                      │    │                              │
│  - Boots app once    │    │  index.md (routing table)    │
│  - Routes to tools   │    │  HOW_DATA_WORKS.md           │
│  - JSON in, text out │    │  Domain files                │
│  - Read-only default │    │  Query recipes               │
│  - Session logging   │    │  Generated from annotations  │
└──────────┬───────────┘    └──────────────────────────────┘
           │
           ▼
┌──────────────────────────────────────────────────────────┐
│  Fat Skills (application code — all the logic)           │
│                                                           │
│  QueryDatabaseTool    — SQL with AST validation           │
│  ReadModelSchemaTool  — introspection + annotations       │
│  SearchFilingsTool    — campaign finance search            │
│  NetworkAnalysisTool  — entity relationship mapping        │
│  JobInspectorTool     — background job status              │
│  + dozens more, all tested, all reusable                   │
│                                                           │
│  AR models with structured annotations                    │
│  CI drift test enforcing annotation coverage              │
└──────────────────────────────────────────────────────────┘
```

## Why This Works

When the tool logic lives in the app, it gets tested with the app. When the data model changes, the tool changes in the same commit. When a new developer reads the code, the tool is right there next to the model it operates on. There is no separate "agent infrastructure" to maintain, no SDK to update, no protocol adapter that drifts out of sync.

## What Each Layer Does

**The harness** routes commands to tools. `gl call query_database '{"sql":"SELECT 1"}'` finds `QueryDatabaseTool`, calls it, prints the result. The harness handles flags (`--prod` for production, `--allow-writes` for write tools), pipe mode for batch operations, and self-discovery (`--tools-json`). That's it.

**The fat skills** do everything else. `ReadModelSchemaTool` doesn't just dump columns. It reads the model file, parses structured annotations, and returns status lifecycles, JSONB schemas, quirks, and non-standard FK explanations. `QueryDatabaseTool` AST-validates SQL to prevent writes. These tools are tested, work in multiple contexts, and compose with each other.

**The agent skills** are short markdown files (~100 lines) that tell the AI agent how to think. "Read the schema index. Pick the right domain file. Look at query recipes. Build SQL using the patterns and quirks from the docs. Execute via the CLI." Skills are orchestration instructions, not code.

**The model annotations** are the source of truth. Structured comments inside every model class, parseable by regex, next to the code they describe. A CI test fails if any model is unannotated. A scaffold generator reads annotations and produces reference docs. The annotations live with the code so drift is obvious.

## The 22 Patterns That Break AI Agents

These are the specific data patterns that AI agents consistently get wrong without documentation. Any codebase of sufficient complexity will have analogous patterns.

1. **Cross-model delegation.** `User.verified?` isn't a column. It delegates to `membership.active?`. An agent writing `WHERE verified = true` gets zero results.

2. **Three-state nullable booleans.** `true` = evaluated yes, `false` = evaluated no, `nil` = not yet evaluated. `WHERE col = false` and `WHERE col IS NOT TRUE` have different semantics.

3. **Non-standard FK naming.** `posts.author_id → users` (not "authors"). An agent guessing JOIN conditions from column names joins to wrong tables.

4. **Hidden storage.** Post body text lives in `action_text_rich_texts`, not `posts`. `SELECT body FROM posts` returns NULL for every row.

5. **String status columns (not enums).** Values enforced in Ruby, invisible to SQL. `SELECT DISTINCT status FROM table` is the only way to discover valid values.

6. **One-way status transitions.** You can't UPDATE a record backward through its lifecycle. The validation rejects it silently from SQL's perspective.

7. **Denormalized fields that go stale.** `view_count` is manually synced, not real-time. Queries against it miss recent activity.

8. **Write-once columns.** The setter silently ignores writes if the column already has a value. No error raised.

9. **JSONB arrays vs JSONB objects.** The column type is `jsonb` for both, but `jsonb_object_keys()` fails on arrays. You have to know which is which.

10. **Merge chains with transitive closure.** Record A merges into B, B merges into C. Following the chain requires a loop, not a single JOIN.

11. **Conditional validations.** Fields required in one state but optional in another. Enforced in Ruby, invisible to SQL.

12. **JSONB with multiple formats.** Versioned data where old records have `{"name": "John"}` and new records have `{"name": {"value": "John", "confidence": "high"}}`.

13. **Scope quirks.** "Real" users signed up. "Discovered" users were found via API scraping. `User.count` includes both, silently.

14. **Feature flags controlling data format.** Data exists in different formats depending on which flag was active at creation time.

15. **IP address matching semantics.** IPv6 uses CIDR /48 prefix matching. IPv4 uses exact match. Same column, different query logic.

16. **Counter caches with non-standard naming.** Looks like a computed value but auto-updates on insert/delete.

17. **Polymorphic association string matching.** `record_type = 'Post'` (class name), not `record_type = 'posts'` (table name).

18. **Multiple independent state dimensions.** One model with three different status columns that transition independently.

19. **Type-dependent required associations.** A record with `email_type = "digest"` MUST have `digest_run_id`. Enforced in Ruby.

20. **Bidirectional propagation.** When one record changes state, related records across multiple tables change too, via callbacks not triggers.

21. **Dual matching systems.** Modern records use one ID scheme, legacy records use another. Queries must check both with fallback.

22. **Locked items in partially-completed operations.** Items with an external ID are committed and immutable. Retry resumes from the first unlocked item.

## The Annotation Format

Annotations go inside the class definition. Structured comments, parseable by regex, zero runtime cost.

```ruby
class Contribution < ApplicationRecord
  # == Data Documentation ==
  # Campaign finance contribution record. Links donors to committees via filings.
  #
  # == Status Lifecycle ==
  # pending → verified → posted
  #          ↘ rejected
  #          ↘ flagged → under_review → verified | rejected
  #
  # == Key Columns ==
  # donor_name: String. Free text, NOT a FK. Same donor may appear with variations.
  # donor_address: String. Self-reported. Often a PO box or agent address.
  # committee_id: FK → Committee. The receiving campaign committee.
  # amount_cents: Integer. Stored in cents to avoid float rounding.
  # filing_id: String. Reference to the official filing (e.g., FPPC Form 460).
  # filing_period: String. "semi-annual-2024-h1" or "pre-election-2024-primary".
  # occupation: String. Self-reported. Often blank or "retired".
  # source: String. Where we discovered this record (api_sync, manual, scrape).
  # verified_at: Timestamp. Set when cross-referenced against official filings.
  # contribution_date: Date. The actual date of the contribution (NOT created_at).
  #
  # == Quirks ==
  # - amount_cents, not amount_dollars. Divide by 100 for display.
  # - donor_name is free text. The same person may appear as "John Smith",
  #   "J. Smith", "Smith, John", "SMITH JOHN". Fuzzy matching required.
  # - filing_id format varies by jurisdiction (CA FPPC vs SF Ethics vs FEC)
  # - contribution_date can be months before the filing date
  # - Contributions over $5,000 to a single committee in a calendar year
  #   trigger additional disclosure requirements (tracked via flagged status)
  #
  # == Non-Standard FKs ==
  # verified_by_id → User (the admin who verified)
  # original_filing_id → Filing (the raw filing this was extracted from)
```

**Why structured comments (not a DSL, not YARD, not a gem):**
- Zero runtime cost
- Machine-parseable with simple regex (~180 line parser)
- Next to the code that implements the behavior (drift is obvious)
- Works with all Ruby tools (grep, IDE)
- No dependency to install or maintain

## The Drift Test

A CI test that fails if:
- Any ActiveRecord model is missing `== Data Documentation ==`
- Any model is missing from the domain config
- JSONB columns lack schema documentation
- Status columns lack lifecycle diagrams

This is the single most important piece of the system. Without CI enforcement, annotations rot within weeks. The drift test makes it impossible to add a column or model without documenting it. Every PR that touches the data model must also touch the documentation, and CI verifies it.

## The Self-Improving Loop

Every investigation produces session metadata: which tools were called, which queries failed, what workarounds were needed. A maintenance skill reads this metadata and:

- Fixes recurring SQL errors in schema docs
- Adds missing steps to investigation templates
- Adds new query recipes based on queries users actually run
- Regenerates docs from updated annotations

The system gets better every time you use it. Not via ML. Via structured documentation improvement driven by real usage data.

The first time an agent hits a quirk (like discovering `donor_name` is free text, not a FK), it fails, the human corrects it, and the session log captures the correction. The maintenance skill reads that log and adds the quirk to the schema docs. The next agent never makes the same mistake.

Over time, the documentation converges toward completeness. Not because someone sat down and wrote perfect docs, but because every real investigation reveals and fixes one more gap.

## The Numbers

- 130+ AR models annotated
- 88 JSONB columns documented with schemas
- 47 status columns with lifecycle diagrams
- 22 data quirks documented
- 20+ SQL query recipes across 8 domains
- 40+ tools (all tested, all reusable across contexts)
- CI drift test enforcing annotation coverage
- ~200 LOC for the CLI harness
- ~100 LOC per agent skill (markdown orchestration instructions)

## How to Build This for Your Application

1. Create a domain config mapping your models to logical groupings
2. Write an annotation parser (~180 lines, zero deps)
3. Write a scaffold generator that reads annotations + introspection → docs
4. Deeply annotate your 5-10 hardest models manually (find your version of the 22 quirks)
5. Mass-annotate remaining models with stubs (stubs alone are 80% of the value)
6. Enrich key model descriptions
7. Run the scaffold generator to produce reference docs
8. Write a narrative doc explaining how your data actually works
9. Add query recipes to domain docs
10. Add a drift test (CI enforcement that prevents rot)
11. Add schema docs to your project instructions routing table
12. Create orchestration skills (short markdown files)
13. Write a thin CLI harness to expose your existing tools

The harness is the easy part. The annotations and the drift test are the hard parts. Everything else follows from those two.
