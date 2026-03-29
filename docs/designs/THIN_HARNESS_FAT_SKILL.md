# Thin Harness, Fat Skill: How We Built CLI Intelligence for Garry's List

A technical blueprint for making AI coding agents deeply understand your data model. Detailed enough to replicate in any Rails codebase.

## The Problem

Claude Code is good at writing code but bad at understanding your data. It doesn't know that `User.verified?` isn't a column, that `author_id` on posts points to users (not authors), that `garrylist_worthy = nil` means "unevaluated" not "false", or that post body text lives in a completely different table via ActionText. Every data question becomes a 5-minute discovery round-trip.

YC's internal agent is brutal because it deeply understands data semantics. We wanted the same thing.

## The Architecture

```
┌─────────────────────────────────────────────────────────┐
│  Claude Code (orchestration layer)                       │
│                                                          │
│  /data skill          /schema-update skill               │
│  /data-investigation   /journo-audit                     │
│  "Answer data questions"  "Maintain schema docs"         │
│                                                          │
│  Reads: docs/schema/*.md, model annotations              │
│  Calls: bin/gl sql, bin/gl schema, bin/gl call ...       │
│  Logs:  ~/.garryslist/experiments/                        │
└──────────────┬──────────────────────────────┬────────────┘
               │                              │
               ▼                              ▼
┌──────────────────────┐    ┌─────────────────────────────┐
│  bin/gl (thin harness)│    │  docs/schema/ (static docs) │
│                      │    │                              │
│  - Boots Rails once  │    │  index.md (routing table)    │
│  - Routes to tools   │    │  HOW_DATA_WORKS.md           │
│  - JSON in, text out │    │  8 domain files              │
│  - Read-only default │    │  20 query recipes            │
│  - Session logging   │    │  Generated from annotations  │
└──────────┬───────────┘    └──────────────────────────────┘
           │
           ▼
┌──────────────────────────────────────────────────────────┐
│  Rails App (fat skills — all the logic)                   │
│                                                           │
│  29 ChatTools (existing) + 13 new tools                   │
│  QueryDatabaseTool    — SQL with AST validation           │
│  ReadModelSchemaTool  — introspection + annotations       │
│  WriterProfileTool    — journalist coverage stats          │
│  OutletProfileTool    — publication analytics              │
│  SearchArticlesTool   — content pipeline search            │
│  CorpusSearchTool     — journalist article corpus          │
│  JobInspectorTool     — SolidQueue job status              │
│  + 6 more ops/investigation tools                         │
│                                                           │
│  130 AR models with == Data Documentation == annotations  │
│  ModelAnnotationParser (extracts structured data)         │
│  SchemaScaffoldGenerator (annotations → docs)             │
│  SchemaAnnotationTest (CI drift enforcement)              │
└──────────────────────────────────────────────────────────┘
```

## What Each Layer Does

**bin/gl (thin harness):** ~200 lines of Ruby. Boots Rails, finds the right ChatTool, passes JSON input, returns output. That's it. No business logic. Handles: `--prod` flag for production DB proxy, `--allow-writes` for write tools, `GL_SESSION=name` for session logging, `--tools-json` for self-discovery. Pipe mode (`cat commands.jsonl | bin/gl pipe`) boots Rails once for batch operations.

**Rails ChatTools (fat skills):** All the logic lives here. Same tools that power the admin chat UI also power the CLI. `ReadModelSchemaTool` doesn't just dump columns... it reads the model file, parses `== Data Documentation ==` annotations, and returns status lifecycles, JSONB schemas, quirks, and non-standard FK explanations. `QueryDatabaseTool` AST-validates SQL to prevent writes. These tools are tested, work in web apps, CLI, rake tasks, and Claude Code.

**Claude Code skills (orchestration):** `/data` reads schema docs, picks the right domain file, builds SQL using query recipes, calls `bin/gl sql`, interprets results, logs the experiment. `/data-investigation` chains multiple tools into structured investigations with session transcripts. `/schema-update` detects annotation drift, fills gaps, regenerates docs. The skills are ~100-line markdown files. They tell Claude Code *how to think*, not *how to execute*.

**Model annotations (source of truth):** Every one of our 130 ActiveRecord models has structured comments inside the class definition. `SchemaScaffoldGenerator` reads them + Rails introspection to produce `docs/schema/*.md`. A CI test fails if any model is unannotated.

---

## Part 1: The Annotation Format (the foundation everything depends on)

Annotations go INSIDE the class definition, after the `class Model < ApplicationRecord` line. This is important because many models already have free-form operational comments OUTSIDE the class (above it). Those coexist. The structured annotations go inside.

### Exact format

```ruby
class Membership < ApplicationRecord
  # == Data Documentation ==
  # Membership lifecycle. One per user. Status drives user.verified? delegation.
  #
  # == Status Lifecycle ==
  # draft → applied → approved → active → expired
  #                 ↘ rejected    ↘ applied       ↘ active (re-pay)
  #                 ↘ archived
  #                 ↘ blocked (terminal)
  #
  # == Key Columns ==
  # user_id: FK → User. One membership per user.
  # status: String (NOT enum). See lifecycle above. Enforced by ALLOWED_TRANSITIONS.
  # version: Integer. 1=welcome email, 2=conversational onboarding. Immutable after creation.
  # extracted_profile_data: JSONB {name: String|{value: String, confidence: String}, ...}
  #   TWO formats! Legacy flat strings, new rich objects. Use safe_extracted_profile_data.
  # approved_at: Timestamp. Set when admin approves. State history marker.
  # activated_at: Timestamp. Set when Stripe payment completes.
  #
  # == Quirks ==
  # - User.verified? delegates here — no boolean on users
  # - Status transitions are one-way (validated by status_cannot_regress)
  # - version set at creation by FeatureFlag.enabled?(:conversational_onboarding)
  # - extracted_profile_data has TWO formats — always use safe_extracted_profile_data
  #
  # == Non-Standard FKs ==
  # approved_by_id → User (the admin who approved)
```

### Sections

- `== Data Documentation ==` — 1-2 sentence description (REQUIRED)
- `== Status Lifecycle ==` — ASCII state diagram. For models with multiple independent state dimensions, use named sections: `== Status Lifecycle: crawl_status ==`
- `== Key Columns ==` — every column except id, created_at, updated_at, with semantic description (REQUIRED)
- `== Quirks ==` — non-obvious behavior, gotchas, things that surprise
- `== Non-Standard FKs ==` — FKs where column name doesn't match `model_id` convention
- `== JSONB Schemas ==` — only if not already inline in Key Columns

### Why structured comments (not a DSL, not YARD, not a gem)

- Zero runtime cost
- Machine-parseable with simple regex (the parser is ~180 lines)
- Next to the code that implements the behavior (drift is obvious)
- Works with all Ruby tools (grep, IDE)
- No dependency to install or maintain

---

## Part 2: The 22 Data Quirks That Break AI Agents

These are the specific patterns we discovered that Claude Code consistently gets wrong without documentation. If you're replicating this for your codebase, audit for analogous patterns.

### 1. Cross-model delegation (the biggest one)
```ruby
# User.verified? is NOT a column on users.
# It delegates to membership.active? via:
scope :verified, -> { joins(:membership).where(memberships: { status: "active" }) }
```
An agent writing `SELECT * FROM users WHERE verified = true` gets zero results. Correct query requires a JOIN.

### 2. Three-state nullable booleans
```ruby
# garrylist_worthy on ContentBundle:
# true  = evaluated, worthy
# false = evaluated, not worthy
# nil   = NOT YET EVALUATED (not the same as false!)
scope :worthy, -> { where(garrylist_worthy: true) }
scope :evaluated, -> { where.not(garrylist_worthy: nil) }
```
`WHERE garrylist_worthy = false` misses all unevaluated records. `WHERE garrylist_worthy IS NOT TRUE` catches both false and nil (wrong if you want "evaluated as not worthy").

### 3. Non-standard FK naming
```
posts.author_id          → users  (not "authors")
posts.approved_by_id     → users  (not "approved_bys")
memberships.approved_by_id → users
users.blocked_by_id      → users  (self-referential)
users.merged_into_id     → users  (self-referential)
content_sources.writer_id → users
x_threads.created_by_id  → users
x_threads.posted_by_id   → users
content_bundles.merged_into_id → content_bundles (self-ref)
content_bundles.promoted_by_id → content_bundles (self-ref)
```
An agent guessing JOIN conditions from column names will join to wrong tables.

### 4. Hidden storage (ActionText, ActiveStorage)
```ruby
# Post body is NOT in the posts table.
# has_rich_text :body stores text in action_text_rich_texts table.
# To search post body text:
SELECT p.title FROM posts p
JOIN action_text_rich_texts art
  ON art.record_type = 'Post' AND art.record_id = p.id AND art.name = 'body'
WHERE art.body_text ILIKE '%search term%'
```
`SELECT body FROM posts` returns NULL for every row. The column doesn't exist on the table.

### 5. Status columns that are strings, not enums
```ruby
STATUSES = %w[draft applied approved active expired rejected archived blocked].freeze
validates :status, inclusion: { in: STATUSES }
```
No Postgres enum type. The values are enforced in Ruby only. `SELECT DISTINCT status FROM memberships` is the only way to discover valid values from SQL.

### 6. One-way status transitions
```ruby
ALLOWED_TRANSITIONS = {
  "draft" => ["applied"],
  "applied" => ["approved", "rejected", "draft", "archived", "blocked"],
  "approved" => ["active", "applied"],
  # ...
}
validate :status_transition_valid, if: :status_changed?
```
You can't UPDATE a membership from `active` back to `draft`. The validation will reject it. This is invisible to SQL.

### 7. Denormalized fields that go stale
```ruby
# post.view_count is manually synced from article_views, not real-time
# post.view_count_synced_at tells you when it was last updated
# Querying WHERE view_count > 100 may miss posts with recent traffic
```

### 8. Write-once columns
```ruby
def phone_number=(value)
  super if phone_number.blank? && value.present?
end
```
The setter silently ignores writes if the column already has a value. No error raised.

### 9. JSONB arrays vs JSONB objects
```ruby
# tweets on x_threads is a JSONB ARRAY:
# [{text: "...", x_tweet_id: "..."}, {text: "...", x_tweet_id: nil}]
# jsonb_object_keys(tweets) WILL FAIL — it's not an object.
# Use jsonb_array_length(tweets) or tweets->0->>'text'
```
You have to know which JSONB columns are arrays vs objects. The column type is just `jsonb` for both.

### 10. Merge chains with transitive closure
```ruby
# ContentBundle.merged_into_id is a self-referential FK.
# A merges into B, B merges into C. You must follow the chain:
def canonical_bundle
  target = self
  while target&.merged_into_id.present?
    target = target.merged_into
  end
  target
end
```
Querying `WHERE merged_into_id IS NULL` gives you canonical records, but a record's `merged_into` might itself be merged.

### 11. Conditional validations
```ruby
validates :grew_up, :civic_anger_story, length: { minimum: 80 },
          unless: :skip_essay_validation?

def skip_essay_validation?
  draft? || activation_source.present? || conversational_onboarding?
end
```
Essay fields can be blank for drafts, imported users, and conversational onboarding users. You can't enforce this in SQL.

### 12. JSONB with multiple formats (versioned data)
```ruby
# extracted_profile_data on Membership has TWO formats:
# Legacy: {"name": "John"}
# New:    {"name": {"value": "John", "confidence": "high"}}
# Use safe_extracted_profile_data to handle both.
```

### 13. Scope quirk: "real" vs "discovered" users
```ruby
scope :discovered, -> { where.not(discovered_via: nil) }
scope :real, -> { where(discovered_via: nil) }
```
"Real" users signed up. "Discovered" users were found via API scraping. They're invisible in most queries. `User.count` includes both.

### 14. Feature flags controlling data format
```ruby
def self.current_version
  FeatureFlag.enabled?(:conversational_onboarding) ? VERSION_CONVERSATIONAL : VERSION_WELCOME_EMAIL
end
```
Data may exist in different formats depending on which feature flag was active at creation time. Queries must handle both versions.

### 15. IPv6 neighborhood matching (different semantics than IPv4)
```ruby
scope :sharing_ip_neighborhood, ->(ip) {
  if ip.include?(":")
    where("registration_ip::inet <<= set_masklen(?::inet, 48)::cidr", ip)  # /48 prefix
  else
    where(registration_ip: ip)  # exact match
  end
}
```

### 16. Counter cache with non-standard naming
```ruby
belongs_to :action_group_topic, counter_cache: :upvotes_count
```
`upvotes_count` looks like a computed value but is a cached counter that auto-updates on insert/delete.

### 17. Polymorphic association string matching
```ruby
# action_text_rich_texts uses record_type/record_id polymorphic
# record_type = "Post" (class name as string, not table name)
WHERE record_type = 'Post'   -- correct
WHERE record_type = 'posts'  -- WRONG
```

### 18. Multiple independent state dimensions on one model
```ruby
# XThread has THREE independent state dimensions:
# status:            draft/scheduled/posting/posted/failed/cancelled
# generation_status: nil/generating/generated/failed
# target_account:    personal/org
#
# UserEmail has TWO:
# status:     pending/generating/generated/approved/sending/sent/failed/bounced/cancelled
# email_type: digest/welcome/response/outreach/reminder/event_invitation/...
```
Each needs its own `== Status Lifecycle: column_name ==` section.

### 19. Email type determines required associations
```ruby
validates :digest_run, presence: true, if: -> { email_type == "digest" }
validates :event_email_run, presence: true, if: -> { email_type.in?(EVENT_EMAIL_TYPES) }
```
A UserEmail with `email_type = "digest"` MUST have `digest_run_id`. This is a data constraint enforced in Ruby, invisible to SQL.

### 20. Worthiness propagation (bidirectional)
When a ContentBundle's root XPost becomes worthy, the bundle and all its items become worthy too. When a ContentSource becomes worthy, all bundles containing it become worthy. This propagation happens via callbacks, not SQL triggers.

### 21. OCD ID + legacy district fallback
Election data has two matching systems. Modern: OCD IDs (`ocd-division/country:us/state:ca/...`). Legacy: `district_type + district_number`. Queries must check OCD first, fall back to legacy.

### 22. Locked tweets in partially-posted threads
```ruby
# In x_threads.tweets JSONB array:
# Tweets with x_tweet_id set are "locked" — already live on X, cannot edit
# retry! resumes from first tweet WITHOUT x_tweet_id
```

---

## Part 3: The Annotation Parser (ModelAnnotationParser)

`app/services/concerns/model_annotation_parser.rb` — ~180 lines, zero dependencies.

### How it works

1. Reads the model file as a string
2. Scans for `# == Section Name ==` markers (regex: `/^\s*#\s*==\s*(.+?)\s*==\s*$/`)
3. Collects all comment lines between markers as section body
4. Stops collecting when it hits a non-comment line (the actual Ruby code)
5. Returns a `ParsedAnnotation` struct with typed fields

### Edge cases we hit

**Existing comments outside the class.** XThread had 31 lines of operational docs BEFORE the `class` line. The parser works fine because it scans for `== Section ==` markers, not just any comments. Free-form comments are ignored.

**Non-standard FK section format.** Initial parser used `parse_list_section` which expected `- ` prefixed lines. FK annotations don't use dashes (`approved_by_id → User`). Fixed by changing the parser to accept all non-blank lines, not just dash-prefixed ones.

**Multiple status dimensions.** The parser supports named sections: `== Status Lifecycle: crawl_status ==` maps to key `crawl_status` in the `status_lifecycles` hash. The default `== Status Lifecycle ==` maps to key `status`.

**JSONB inline in Key Columns.** We document JSONB schemas inline: `tweets: JSONB Array of tweet objects [{text: String, x_tweet_id: String?}]`. The parser extracts these by detecting "JSONB" in Key Columns lines and adds them to the `jsonb_schemas` hash.

**Continuation lines.** Column descriptions can span multiple lines if indented:
```ruby
# extracted_profile_data: JSONB {name: String|{value: String, confidence: String}}
#   TWO formats! Legacy flat strings, new rich objects.
```
The parser handles this by checking for indentation on the line following a column definition.

### Key code: section extraction

```ruby
def extract_sections(content)
  lines = content.lines
  sections = {}
  current_section = nil
  current_body = []

  lines.each do |line|
    if line =~ SECTION_MARKER
      sections[current_section] = current_body.join.strip if current_section
      current_section = $1.strip
      current_body = []
    elsif current_section
      if line =~ /^\s*#(.*)$/
        current_body << $1.sub(/^ /, "") + "\n"
      else
        # Non-comment line — end of annotation block
        sections[current_section] = current_body.join.strip
        current_section = nil
        current_body = []
      end
    end
  end

  sections[current_section] = current_body.join.strip if current_section
  sections
end
```

---

## Part 4: The Scaffold Generator (SchemaScaffoldGenerator)

`app/services/schema_scaffold_generator.rb` — ~200 lines.

### What it does

1. Reads `config/schema_domains.yml` to know which models go in which domain doc
2. For each model: introspects Rails (columns, associations, enums) AND parses annotations from the model file
3. Generates a markdown section with: description, status lifecycle diagrams, column table, associations, quirks, non-standard FKs
4. Writes to `docs/schema/{domain_name}.md`
5. Generates `docs/schema/index.md` with a routing table and all-tables quick lookup

### Query recipe preservation (the tricky part)

Each domain doc has a `## Query Recipes` section with hand-written SQL patterns. The generator MUST preserve these across regeneration.

```ruby
QUERY_RECIPES_MARKER = "## Query Recipes"

def extract_existing_recipes(path)
  return nil unless File.exist?(path)
  content = File.read(path)
  marker_index = content.index(QUERY_RECIPES_MARKER)
  return nil unless marker_index
  content[(marker_index + QUERY_RECIPES_MARKER.length)..].strip.presence
end
```

Everything above the marker is regenerated. Everything below is preserved. If the marker doesn't exist, an empty one is appended.

### Status extraction fallback

If a model has no annotation but has a `STATUSES` constant or Rails enum, the generator extracts values automatically:

```ruby
def extract_statuses(klass)
  if klass.const_defined?(:STATUSES, false)
    return klass.const_get(:STATUSES)
  end
  if klass.respond_to?(:defined_enums) && klass.defined_enums.key?("status")
    return klass.defined_enums["status"].keys
  end
  nil
end
```

### Domain config

`config/schema_domains.yml` maps model class names to domains:

```yaml
users_and_auth:
  - User
  - Membership
  - Session
  - LoginEvent
  # ...

content_and_publishing:
  - Post
  - Channel
  - Story
  # ...
```

**Gotcha: non-AR classes.** The initial config had `Setting` and `Endorsement` which aren't ApplicationRecord subclasses. The generator logs warnings and skips them. We removed them from the YAML.

**Gotcha: infrastructure bucket.** First pass put 83 models in "infrastructure." We redistributed: WritingVoice/Writer went to content_and_publishing, ArticleAnalysis went to rag_and_ingestion, BlockListMatch went to users_and_auth, etc. Infrastructure ended up with 7 models (FeatureFlag, CronLog, etc.).

---

## Part 5: The Mass Annotation Strategy

### The 7 hardest models (annotated deeply, manually)

These prove the annotation format handles every edge case:

1. **XThread** — multiple state dimensions (status + generation_status + target_account), array JSONB (tweets), existing top-of-file comments, deprecated columns
2. **Membership** — one-way transitions (ALLOWED_TRANSITIONS), versioned JSONB (two formats), conditional validations, cross-model delegation
3. **ContentSource** — multiple crawl states, three-state boolean, thread fields
4. **ContentBundle** — merge chains (self-ref FK), three-state worthy, bidirectional propagation
5. **Post** — two independent state dimensions, ActionText hidden storage, denormalized view counts, non-standard FKs
6. **UserEmail** — status + email_type dimensions, conditional association requirements
7. **User** — no status column but delegates verification, blocked_at independent of membership, write-once phone, discovered_via scope split

### The remaining 123 models (auto-stubbed, enriched)

Script approach:
1. Rails runner iterates all models in schema_domains.yml
2. For each: reads columns via `klass.columns`, generates `== Data Documentation ==` + `== Key Columns ==` stub
3. Inserts annotation block after the `class` line via string substitution
4. Second pass: 59 models get enriched descriptions from a manually curated hash

```ruby
# The stub generator (simplified):
cols = klass.columns.reject { |c| %w[id created_at updated_at].include?(c.name) }
annotation = "  # == Data Documentation ==\n"
annotation += "  # #{model_name}.\n"  # placeholder
annotation += "  #\n"
annotation += "  # == Key Columns ==\n"
cols.each do |col|
  annotation += "  # #{col.name}: #{col.type}.\n"
end
```

**Gotcha: the stubs pass CI but aren't useful.** `status: string.` tells Claude nothing. The enrichment pass and the drift test's tier system handle this. Tier 1 columns (JSONB, status, non-standard FK) must have real descriptions. Tier 2 (everything else) can have stubs.

### JSONB schema discovery

For the deep annotations, we queried the production database:
```sql
SELECT DISTINCT jsonb_object_keys(signup_metadata) FROM users WHERE signup_metadata IS NOT NULL LIMIT 1000;
-- Returns: signup_source, referrer, utm_campaign, utm_source, utm_medium
```

**Gotcha: array JSONB columns.** `jsonb_object_keys()` fails on array columns (tweets, atoms). For those, use:
```sql
SELECT jsonb_typeof(tweets) FROM x_threads LIMIT 1;  -- returns "array"
SELECT tweets->0 FROM x_threads WHERE tweets != '[]' LIMIT 1;  -- returns first element
```

**Gotcha: large tables timeout.** The `bin/gl sql` tool has a 10-second timeout. For tables with millions of rows, use `TABLESAMPLE`:
```sql
SELECT DISTINCT jsonb_object_keys(metadata)
FROM content_sources TABLESAMPLE SYSTEM(1)
WHERE metadata IS NOT NULL;
```

---

## Part 6: The Drift Test

`test/docs/schema_annotation_test.rb` — CI enforcement that prevents annotations from going stale.

### What it checks

1. Every `.rb` file in `app/models/` that defines a class inheriting from `ApplicationRecord` has a `== Data Documentation ==` section
2. Every model is listed in `config/schema_domains.yml`
3. JSONB columns have schema documentation (inline or in JSONB Schemas section)
4. Status columns have `== Status Lifecycle ==` sections

### Filtering non-AR classes

The test must skip: `Current` (ActiveSupport::CurrentAttributes), `AdminSession` (plain Ruby), `Newsroom::Theme` (PORO), concern modules, HitCounter modules.

```ruby
# Detect AR models by checking if class < ApplicationRecord
# Not by file location (app/models/ contains non-AR classes)
```

---

## Part 7: The CLI Harness (bin/gl)

### Core routing

```ruby
# lib/gl/cli.rb
class Cli
  def call(tool_name, input_json)
    tool_class = discover_tool(tool_name)
    runner = ToolRunner.new(tool_class, JSON.parse(input_json))
    runner.call
  end
end
```

### Tool discovery

Tools are Rails ChatTool services. The CLI discovers them by naming convention:
```ruby
def discover_tool(name)
  "ChatTools::#{name.camelize}Tool".constantize
end
```

`bin/gl sql '{"query": "SELECT ..."}' ` maps to `ChatTools::QueryDatabaseTool`.

### Pipe mode

For batch operations, boot Rails once:
```bash
cat commands.jsonl | bin/gl pipe
```
Each line is `{"tool": "query_database", "input": {"query": "SELECT ..."}}`. Results stream to stdout as JSONL.

### Self-discovery

```bash
bin/gl --tools-json  # outputs all tools with schemas and examples
```
This is what Claude Code reads to know what tools are available.

### Production DB access

```bash
bin/gl --prod sql "SELECT COUNT(*) FROM users"
```
Routes through the read-only production proxy (`bin/rails db:prod:start` must be running). Safety: queries are AST-validated, writes are rejected.

---

## Part 8: The Skills (Claude Code orchestration)

### /data skill

`.claude/skills/data/SKILL.md` — ~100 lines of markdown. Tells Claude Code:

1. Read `docs/schema/index.md` first
2. Identify which domain file(s) to read
3. Read those files, look at query recipes
4. Build SQL using the patterns, quirks, and FK info from the docs
5. Execute via `bin/gl sql`
6. When docs are unclear, fall back to DB inspection: `bin/gl sql "SELECT DISTINCT status FROM memberships"`
7. Log the experiment to `~/.garryslist/experiments/`

### /schema-update skill

`.claude/skills/schema-update/SKILL.md` — separate skill for maintenance:

1. Run `bin/test-lane test/docs/schema_annotation_test.rb` to detect drift
2. For each failing model: read the model code, introspect columns, generate annotation
3. Run `bin/rails schema:scaffold` to regenerate docs
4. Verify drift test passes

### Why two skills (not one)

`/data` is read-only, safe, high-frequency. You run it 20 times a day.
`/schema-update` modifies 150+ source files and regenerates docs. You run it after migrations.
Different safety profiles, different frequencies, different mental models.

---

## Part 9: Where Investigation Artifacts Go

```
docs/schema/*.md                  — Generated reference docs (8 domain files + index + narrative)
                                    Committed to repo. Claude reads these first.

docs/schema/HOW_DATA_WORKS.md     — Narrative system walkthrough (hand-written)
                                    User lifecycle, content pipeline, election data, engagement.

docs/designs/CLI_INTELLIGENCE.md  — Design doc capturing the vision, architecture decisions.
                                    Committed to repo.

tmp/gl_sessions/{session_name}/   — CLI session transcripts (gitignored).
                                    Raw tool calls + results from bin/gl pipe mode.

~/.garryslist/experiments/        — /data skill experiment logs (per-user, not in repo).
                                    What was asked, what SQL ran, did it work.
                                    Skill reads past experiments to avoid repeating mistakes.

test/docs/schema_annotation_test.rb — CI enforcement. Fails if a model is unannotated,
                                      a JSONB column is undocumented, or a status column
                                      has no lifecycle section.
```

---

## Part 10: Surprising Things We Learned

### 1. Agents can't parallelize Edit tool calls reliably
We launched 4 parallel agents to annotate models by domain. All 4 hit Edit permission denials from Conductor's permission system. The solution: do mass annotation in the main process via a Rails runner script, not via parallel agents.

### 2. The annotation stubs are 80% of the value
Even `status: string.` tells Claude "this column exists and is a string." The type information alone prevents wrong queries. Deep annotations (lifecycle diagrams, JSONB schemas) are the remaining 20% but are critical for the hardest queries.

### 3. Query recipes are the fastest path to correct answers
Instead of Claude figuring out the right JOIN from documentation, it pattern-matches against a pre-built SQL recipe and adapts it. "Active members by signup month" is a recipe. "Active members in San Francisco by signup month" is the same recipe with an added WHERE clause.

### 4. The drift test is the maintenance forcing function
Without CI enforcement, annotations rot within weeks. The drift test makes it impossible to add a column or model without documenting it. This is the single most important piece of the system.

### 5. JSONB schema discovery from prod DB beats code grep
We initially planned a rake task to grep `.dig` and `.fetch` calls from Ruby files. The Codex outside voice correctly pointed out that `SELECT DISTINCT jsonb_object_keys(col) FROM table` is faster and more accurate. The grep approach was dropped.

### 6. ~130 AR models, not 152 files
The `app/models/` directory has ~193 files but only ~130 are ApplicationRecord subclasses. The rest are concerns (modules), POROs (Current, AdminSession, Newsroom::Theme), nested modules (HitCounters), and other non-AR classes. The drift test must filter correctly.

### 7. Domain config needs curation, not auto-detection
Initial auto-categorization put 83 models in "infrastructure" — useless. Manual redistribution based on "what would you query together?" produced much better groupings. The YAML is small and changes rarely.

### 8. Authority hierarchy prevents doc conflicts
```
Model annotations (== Data Documentation ==)  ← SOURCE OF TRUTH
         │
         ▼ (scaffold generator reads)
docs/schema/*.md (generated domain docs)       ← DERIVED
         │
docs/schema/HOW_DATA_WORKS.md                  ← NARRATIVE (hand-written)
docs/ARCHITECTURE.md                           ← SERVICE MAP (different scope)
```
No overlap. ARCHITECTURE.md describes services and their purpose. Schema docs describe data semantics. Different audiences, different questions.

---

## The Numbers

- 130 AR models annotated
- 88 JSONB columns documented with schemas
- 47 status columns with lifecycle diagrams
- 22 data quirks documented
- 20 SQL query recipes across 8 domains
- 42 ChatTools total (29 existing + 13 new)
- CI drift tests enforcing annotation coverage
- 2 Claude Code skills (`/data`, `/schema-update`)
- ~200 LOC for the CLI harness
- ~15K LOC total on the branch (236 files)

---

## Part 11: Real Use Cases — What This System Actually Does

The architecture above isn't theoretical. Here are the concrete investigation workflows it powers, from simple data questions to multi-day journalism investigations.

### Use Case 1: Simple Data Questions (30 seconds)

**"How many active members signed up this month?"**

Without schema docs, Claude Code tries `SELECT COUNT(*) FROM users WHERE active = true AND created_at > '2026-03-01'`. Fails. There's no `active` column on users. Verified status is on memberships.

With `/data` skill:
1. Reads `docs/schema/index.md` → routes to `users_and_auth.md`
2. Sees Query Recipe: "Active members by signup month"
3. Runs the recipe via `bin/gl sql`:
```sql
SELECT COUNT(*) FROM users u
JOIN memberships m ON m.user_id = u.id
WHERE m.status = 'active' AND u.created_at > '2026-03-01'
```
Correct on the first try. The schema doc taught Claude the join pattern and the membership delegation quirk.

### Use Case 2: Debugging a User ("Why can't they log in?") (2 minutes)

**Template:** `lib/gl/investigations/user_debug.md`

```
1. bin/gl user jane@example.com
   → Full profile: membership status, screening scores, block list matches,
     social connections, device fingerprints

2. bin/gl sql "SELECT status, updated_at FROM memberships WHERE user_id = 123
   ORDER BY updated_at DESC LIMIT 5"
   → Status history: was she blocked? expired? rejected?

3. bin/gl sql "SELECT event_type, COUNT(*) FROM email_events
   WHERE email_address = 'jane@example.com' GROUP BY event_type"
   → Delivery stats: is email bouncing?

4. bin/gl call inspect_jobs '{"action": "failed", "user_id": 123}'
   → Any failed background jobs for this user?

5. bin/gl call read_logs '{"pattern": "jane@example.com", "lines": 50}'
   → Raw application logs
```

**Without the system:** Open Rails console, manually query 5 tables, forget the right column name for email bounce status, spend 10 minutes discovering `email_events.event_type` values.

**With the system:** Claude chains 5 tool calls in 30 seconds, each informed by schema docs. Session logged to `~/.garryslist/data-investigation-sessions/` for review.

### Use Case 3: Delivery Investigation ("Digests didn't go out") (3 minutes)

**Template:** `lib/gl/investigations/delivery_investigation.md`

```
1. bin/gl call cron_status '{"action": "overdue"}'
   → Did the digest cron fire? Is it overdue?

2. bin/gl call inspect_jobs '{"action": "failed"}'
   → Any DigestMailJob failures in the queue?

3. bin/gl sql "SELECT id, status, total_count, sent_count, failed_count,
   created_at FROM digest_runs ORDER BY created_at DESC LIMIT 5"
   → Recent digest run status

4. bin/gl call inspect_jobs '{"queue_depth": true}'
   → Is the mail queue backed up?

5. bin/gl call read_logs '{"pattern": "DIGEST", "lines": 100}'
   → Error messages in logs

6. bin/gl sql "SELECT status, COUNT(*) FROM user_emails
   WHERE digest_run_id = (SELECT MAX(id) FROM digest_runs) GROUP BY status"
   → Per-email breakdown for the latest run
```

The schema docs matter here because `user_emails.status` has 9 possible values (pending/generating/generated/approved/sending/sent/failed/bounced/cancelled) and Claude needs to know that `email_type = 'digest'` requires `digest_run_id` to be set (conditional validation, quirk #19).

### Use Case 4: Outlet Analysis ("Analyze SF Chronicle's Housing Coverage") (5-10 minutes)

**Template:** `lib/gl/investigations/outlet_analysis.md`

This is the canonical use case that motivated building the entire system. A human doing this manually takes a week. Claude Code does it in 5-10 minutes.

```
Phase 1: Outlet Profile
  bin/gl call outlet_profile '{"publication": "sf-chronicle"}'
  → Aggregate stats: article count, avg quality, avg bias, writer rankings,
    quality distribution, violation fingerprint

Phase 2: Article Corpus
  bin/gl call search_articles '{"publication": "sf-chronicle", "topic": "housing", "days": 90}'
  → All housing articles, sorted by quality/bias scores

Phase 3: Writer Deep-Dives (for each flagged writer)
  bin/gl call writer_profile '{"name": "Heather Knight"}'
  → Spider chart: bias, quality, sourcing, framing, accuracy
  → Hobby horses: favorite topics they return to
  → Violation fingerprint: which of 20 violation categories they trigger
  → Core beliefs: implied ideological positions
  → Go-to sources: who they quote repeatedly
  → Missing perspectives: who they never quote

Phase 4: Fact-Checks (for highest-violation articles)
  bin/gl fact-check https://sfchronicle.com/housing-article-1
  → Claim-level verdicts with evidence from external search

Phase 5: Cross-Reference
  bin/gl search "sf chronicle housing policy"
  → What does the RAG knowledge base know about this topic?

Phase 6: Synthesis
  → Claude synthesizes: patterns across writers, shared violations,
    topic blind spots, sourcing gaps, editorial patterns
```

**What makes this work:** The `WriterProfileTool` returns structured data (spider charts, violation categories) not free text. The `SearchArticlesTool` returns articles with quality/bias scores already computed. Claude doesn't analyze the articles itself... it reads pre-computed analysis and synthesizes patterns. The heavy lifting (20 violation categories, figure sentiment, sourcing analysis) was done during ingestion by `ArticleAnalyzerService`.

### Use Case 5: Journalist Bias Investigation — The Full Pipeline (hours, multi-session)

This is the most ambitious use case. It goes beyond aggregated profiles to build a defensible, evidence-traced bias report about a specific journalist. Two Claude Code skills form a pipeline:

#### Phase A: Build the Corpus (`/journo-extract-all`)

**Goal:** Find EVERY article by a journalist, not just what's in our database.

```
1. Research writer biography
   → Career history, beats covered, awards, affiliations
   → Which outlets they've written for (current + historical)

2. Search Captain datasets (our article DB)
   → bin/gl call corpus_search '{"writer": "Joe Eskenazi", "source": "captain"}'
   → Find all articles we've already ingested

3. Search Exa (external web search)
   → bin/gl call corpus_search '{"writer": "Joe Eskenazi", "source": "exa"}'
   → Find articles NOT in our database (other outlets, older pieces)

4. Ingest missing articles
   → For each URL not already in ContentSource:
     bin/gl call ingest_url '{"url": "https://missionlocal.org/2024/...", "writer": "Joe Eskenazi"}'
   → Creates ContentSource, runs Firecrawl, triggers ArticleBiasAnalysis

5. Confirm corpus completeness
   → bin/gl sql "SELECT COUNT(*) FROM content_sources
     JOIN writers ON writers.id = content_sources.writer_id
     WHERE writers.name = 'Joe Eskenazi'"
   → Verify: we have N articles. Is that plausible for their career length?
```

**Schema docs matter here because:**
- `content_sources.writer_id` points to `writers`, not `users` (non-standard FK, quirk #3)
- The Writer model has `ideological_fingerprint` JSONB with specific structure
- ArticleBiasAnalysis has 20 violation categories, each scored 0.0-1.0
- You need to know that `crawl_status: 'complete'` means the article text is available

#### Phase B: Diarize Every Article (`/journo-audit`)

**Goal:** Read every article individually, take hypothesis-specific notes with direct quotes, build an evidence chain.

This is NOT aggregation. It's individual article analysis against specific hypotheses.

```
Hypotheses (user-defined):
  H1: "Joe Eskenazi frames Asian American political participation
       as a threat to progressive governance"
  H2: "Eskenazi consistently excludes Asian American voices from sourcing"
  H3: "Housing coverage frames market solutions negatively regardless of evidence"

For EACH article (e.g., 47 articles):
  1. bin/gl call read_article '{"content_source_id": 12345}'
     → Full article text

  2. Claude diarizes against all hypotheses:

     DIARY ENTRY: "Asian Americans and the Battle for SF School Board" (2024-02-15)

     H1 EVIDENCE FOR:
       "The Asian American PAC's aggressive spending..." (para 3)
       → Frames participation as "aggressive" — loaded word choice
       "demographics shift that threatens progressive coalition" (para 7)
       → Explicitly frames demographic change as threat

     H1 EVIDENCE AGAINST:
       "community members have legitimate concerns about..." (para 12)
       → Acknowledges legitimate grievances

     H2 SOURCE AUDIT:
       Quoted: SF Democratic Party chair, teachers union rep (2),
               unnamed "progressive activists" (3)
       NOT quoted: Any Asian American community member, parent,
                   or organization leader (0 of 8 total sources)
       → 0/8 sources are Asian American in an article ABOUT Asian Americans

     SERENDIPITOUS DISCOVERY:
       "School board recall" mentioned 4 times, always in context of
       "outside money" — never mentions actual parent grievances that
       drove the recall. Framing pattern: outside agitators, not organic.

     STEELMAN:
       Eskenazi's strongest argument is that large PAC spending in local
       races genuinely distorts democratic processes regardless of the
       spending group's demographics. This is a legitimate concern.

     CONTRARY EVIDENCE:
       Para 15 does quote one Asian American parent approvingly.
       However, the quote is about a non-controversial topic (school
       quality) not the political organizing that is the article's subject.

  3. Repeat for all 47 articles (resumable — skips already-diarized)
```

#### Phase C: Synthesize the Report

After diarizing all articles, Claude synthesizes:

```
SYNTHESIS:

H1 (Asian American participation framed as threat):
  SUPPORTED — 31 of 47 articles (66%)
  Strongest evidence: [3 articles with direct quotes]
  Counter-evidence: [5 articles with balanced framing]
  Pattern: Framing shifts when topic is education (more balanced)
           vs housing/politics (consistently adversarial)

H2 (Excluded from sourcing):
  STRONGLY SUPPORTED — 0.8% Asian American sources across corpus
  vs 34% of SF population. In articles ABOUT Asian Americans,
  8% of sources are Asian American vs 54% unnamed "progressive activists."
  Total sources analyzed: 312 across 47 articles.
  [Full source breakdown table]

H3 (Anti-market housing framing):
  PARTIALLY SUPPORTED — 72% of housing articles frame market
  solutions negatively, but 3 articles show genuine engagement
  with economic evidence. Stronger in opinion columns, weaker
  in straight reporting.

ADVERSARIAL HARDENING:
  Before publishing, the report was challenged:
  - "Could the sourcing gap be explained by availability?" → Addressed:
    Asian American civic organizations are well-established in SF and
    regularly offer media statements. Availability is not the constraint.
  - "Is 47 articles a sufficient sample?" → Addressed: represents 18
    months of coverage, the journalist's primary output during that period.
```

#### Why This Specific Use Case Is Evocative

This workflow illustrates every layer of the architecture working together:

1. **Schema docs** tell Claude that `writer_id` on content_sources is a non-standard FK, that article_analyses have 20 violation categories, that the Writer model has `ideological_fingerprint` JSONB
2. **bin/gl CLI** provides the tools: `corpus_search`, `ingest_url`, `read_article`, `writer_profile`, `sql`
3. **Rails ChatTools** do the heavy lifting: Firecrawl scraping, ArticleBiasAnalysis computation, Captain search, Exa web search
4. **Claude Code skills** orchestrate: `/journo-extract-all` builds the corpus, `/journo-audit` diarizes each article
5. **Session logging** captures every tool call for the self-improvement loop
6. **The self-improvement loop** means the next investigation is faster: query patterns that failed get fixed in schema docs, missing investigation steps get added to templates

A human journalist doing this investigation takes 2-4 weeks. The system does it in hours. And the report is more rigorous because every claim traces to a specific article, paragraph, and direct quote.

### Use Case 6: Election Data Queries (1 minute)

```bash
bin/gl call lookup_candidate '{"query": "London Breed"}'
→ Full candidate profile: races, endorsements, funding, positions

bin/gl call lookup_election_results '{"race": "mayor", "year": 2024}'
→ Results with vote counts, percentages, runoff data

bin/gl call lookup_measure '{"measure": "Prop 36"}'
→ Ballot measure: text, fiscal impact, endorsements, GL position, results
```

Schema docs matter because election data has two matching systems (OCD IDs + legacy district codes, quirk #21), and Person/Candidate/Candidacy/Race is a 4-table join that agents consistently get wrong without documentation.

### Use Case 7: Operations Dashboard (30 seconds)

```bash
bin/gl stats members     → Member counts by status, signup trends, retention
bin/gl stats emails      → Delivery rates, bounce rates, open rates by digest run
bin/gl call cron_status '{"action": "overdue"}'  → Which crons are late?
bin/gl call inspect_jobs '{"action": "failed"}'  → Failed background jobs
bin/gl call deployment_status '{}'               → Current deploy info
```

### The Self-Improving Loop (The Most Important Concept)

Every investigation produces session metadata:

```json
{
  "session_id": "outlet-20260328-sfchron",
  "question": "analyze SF Chronicle housing coverage",
  "tools_used": ["outlet_profile", "search_articles", "writer_profile"],
  "query_failures": [
    "ERROR: column 'author_name' does not exist — did you mean 'author'?"
  ],
  "manual_workarounds": [
    "User manually added JOIN to article_analyses — missing from template"
  ]
}
```

Running `/data-investigation-self-improve` reads all session metadata and:
- Fixes recurring SQL errors in schema docs (adds quirks, fixes column references)
- Adds missing steps to investigation templates
- Adds new query recipes based on queries users actually run
- Regenerates docs from updated annotations

The system gets better every time you use it. Not via ML. Via structured documentation improvement driven by real usage data.

---

## Replication Checklist

To replicate this for your Rails app:

1. Create `config/schema_domains.yml` mapping your models to logical domains
2. Write `ModelAnnotationParser` (copy ours, ~180 lines, zero deps)
3. Write `SchemaScaffoldGenerator` (copy ours, ~200 lines)
4. Add `schema:scaffold` rake task
5. Deeply annotate your 5-10 hardest models manually (find your version of the 22 quirks above)
6. Mass-annotate remaining models with a Rails runner script (stubs are fine)
7. Enrich 50-60 key model descriptions
8. Run `bin/rails schema:scaffold` to generate docs
9. Write `HOW_DATA_WORKS.md` narrative doc
10. Add 15-20 query recipes to domain docs
11. Write the drift test (`schema_annotation_test.rb`)
12. Add schema docs to your CLAUDE.md / project instructions routing table
13. Create `/data` and `/schema-update` skills (markdown files)
14. Write a thin CLI harness if you have existing tools to expose
