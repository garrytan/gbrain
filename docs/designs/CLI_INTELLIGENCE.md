# CLI Intelligence: AI-Native Data Model Documentation

## Problem

Claude Code struggles with data semantics, not schema structure. Column names and types are easy to introspect. What's hard:

- 47 status columns with one-way transitions and state machines
- 88 JSONB columns with zero schema definitions
- Three-state nullable booleans (nil = "unevaluated", not "false")
- Cross-model invariants (User.verified? delegates to membership.active?)
- FK naming mismatches (author_id, writer_id, approved_by_id all point to users)
- Denormalized fields that can be stale (view_count, admin_rating)
- ActionText/ActiveStorage data stored outside the model's table

YC's internal agent is "brutal" because it deeply understands what the data *means*. This project makes Garry's List data self-documenting for AI agents.

## Solution: Model-Level Annotations

Every ActiveRecord model gets structured `== Data Documentation ==` comments inside the class definition. These are the single source of truth for data semantics.

### Annotation Format

```ruby
class Membership < ApplicationRecord
  # == Data Documentation ==
  # Membership lifecycle. One per user. Status drives User#verified? delegation.
  #
  # == Status Lifecycle ==
  # draft → applied → approved → active → expired
  #                 ↘ rejected | archived | blocked (terminal)
  #
  # == Key Columns ==
  # status: String. See lifecycle above. Enforced by ALLOWED_TRANSITIONS.
  # version: Integer. 1=welcome email, 2=conversational. Immutable after creation.
  # extracted_profile_data: JSONB, TWO formats! Legacy flat vs new rich.
  #
  # == Quirks ==
  # - User.verified? delegates here, no boolean on users
  #
  # == Non-Standard FKs ==
  # approved_by_id → User (the admin who approved)
```

### Why Comments (Not a DSL or Gem)

- Zero runtime cost, no dependency
- Machine-parseable (ModelAnnotationParser extracts with regex)
- Next to the code that implements the behavior
- IDE-friendly (grep, YARD, etc.)
- Low friction to add

## Architecture

```
Model files (== Data Documentation == annotations)
         │
         ├──▶ ModelAnnotationParser (extracts structured data)
         │         │
         │         ├──▶ SchemaScaffoldGenerator → docs/schema/*.md
         │         └──▶ ReadModelSchemaTool → bin/gl schema output
         │
         ├──▶ SchemaAnnotationTest (CI drift enforcement)
         │
         └──▶ /data skill (reads docs, queries DB)
              /schema-update skill (maintains annotations)

config/schema_domains.yml (model → domain grouping)
         │
         └──▶ SchemaScaffoldGenerator (groups models into domain docs)
```

### Authority Hierarchy

```
Model annotations         ← SOURCE OF TRUTH for column semantics
         │
         ▼ (scaffold generator reads)
docs/schema/*.md           ← DERIVED (regenerated, except Query Recipes)
         │
docs/schema/HOW_DATA_WORKS.md  ← NARRATIVE (conceptual overview, hand-written)
docs/ARCHITECTURE.md            ← SERVICE MAP (different scope: services, not data)
```

## Data Model Complexity Audit

### By the Numbers
- 130 ActiveRecord models across 8 domains
- 47 status/state columns with transition rules
- 88 JSONB columns
- 22 documented data quirks
- 447 named scopes encoding state logic
- 124 manual state transition methods

### The 22 Quirks (discovered during exploration)

1. User.verified? delegates to membership.active? (no boolean on users)
2. blocked_at/blocked_by_id independent of membership.status
3. discovered_via: nil = real user, present = API-discovered
4. phone_number: write-once (setter silently ignores if set)
5. garrylist_worthy/post_worthy: three-state (nil = unevaluated)
6. Membership extracted_profile_data has TWO JSONB formats
7. Membership status transitions are one-way (ALLOWED_TRANSITIONS)
8. Post body stored in ActionText, not posts table
9. Post view_count/median_time_on_page manually synced, can be stale
10. ContentBundle merge chains via merged_into_id (must follow to canonical)
11. Worthiness propagates bidirectionally (root → items, items → bundles)
12. XThread tweets is JSONB Array (jsonb_object_keys fails)
13. XThread tweets with x_tweet_id are "locked" (already posted)
14. Email type determines required associations (conditional validations)
15. UserEmail final_to/cc/bcc are JSONB Arrays, not strings
16. Channel classification: inherited vs manually assigned
17. FK naming: author_id, writer_id, approved_by_id, blocked_by_id, created_by_id all → users
18. Self-referential FKs: merged_into_id, promoted_by_id, parent_content_source_id
19. Race/BallotMeasure OCD ID matching with legacy district fallback
20. MultiSourceEnrichable backfill: only fills blank fields, never overwrites
21. IP neighborhood matching: IPv6 uses /48 prefix, IPv4 uses exact match
22. User.real vs User.discovered scopes

## Components

### ModelAnnotationParser (`app/services/concerns/model_annotation_parser.rb`)
Extracts sections from model files via regex. Returns ParsedAnnotation struct with:
description, status_lifecycles (Hash), key_columns (Hash), quirks (Array),
non_standard_fks (Array), jsonb_schemas (Hash).

### SchemaScaffoldGenerator (`app/services/schema_scaffold_generator.rb`)
Reads annotations + Rails introspection → generates docs/schema/*.md.
Query Recipes sections preserved across regeneration via marker-based merge.

### SchemaAnnotationTest (`test/docs/schema_annotation_test.rb`)
CI enforcement: every AR model annotated, every model in domain config,
JSONB/status columns annotated, models with STATUSES have lifecycle section.

### ReadModelSchemaTool (enhanced)
`bin/gl schema User` now outputs annotations alongside introspected columns.
Includes description, status lifecycles, quirks, non-standard FKs, and
per-column annotation text in the columns table.

### /data Skill
Read-only data query workflow: understand → explore schema docs → query via
bin/gl sql → interpret. DB inspection fallback when docs are unclear.
Experiment logging to ~/.garryslist/experiments/data-queries.jsonl.

### /schema-update Skill
Annotation maintenance: detect drift → annotate gaps → regenerate docs → verify.
Run after migrations or when drift test fails.

## Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Annotation location | Inside class definition | Coexists with existing top-of-file docs (XThread) |
| Annotation format | Structured comments | Zero runtime cost, machine-parseable, IDE-friendly |
| JSONB discovery | Prod DB queries | More accurate than grepping .dig/.fetch from code |
| Drift enforcement | Strict (every column) | CC makes annotation effort ~2 hours, not 2 weeks |
| Skills | Two separate (/data, /schema-update) | Different safety profiles, frequencies |
| Generated docs | Marker-based merge | Query Recipes preserved across regeneration |
| Column coverage | Two-tier (hard fail + warn) | JSONB/status/FK = hard fail; obvious columns = warn |

## Future Work

- Enrich stub annotations with deeper descriptions (iterative, as models are touched)
- JSONB runtime validation at model level
- Before/after eval cases measuring SQL accuracy improvement
- Annotation format as extractable gem
