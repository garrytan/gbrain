# Election Data

**Purpose:** Election data APIs, discovery pipeline, fixture management, and known quirks.
**When to read:** Before working on election data, Vote Smart, CA SOS, SF Elections APIs, or election discovery/sync.
**Last updated:** 2026-03-10

> This is the authoritative source for election data integration. CLAUDE.md links here.

## Overview

Four external sources feed election data. All are free/public. The hard problem isn't the HTTP calls — it's knowing when government APIs change, move, or break.

| Source | API | Auth | Cost | Rate Limits | Data Available |
|--------|-----|------|------|-------------|----------------|
| Vote Smart | `app.votesmart-api.org` | JWT Bearer (email/password login) | Free (civic use) | ~1 req/s recommended | Always |
| Ballotpedia | via Exa search | Exa API key | Per-query | Standard Exa limits | Always |
| CA Secretary of State | `api.sos.ca.gov` | None | Free | None documented | During/after elections only |
| SF Elections (SODA) | `data.sfgov.org` | None | Free | 1000 req/hour unauthenticated | Always (historical) |

## Credentials

**Vote Smart (new REST API):** Register at votesmart.org, then:
```bash
EDITOR=vim bin/rails credentials:edit
# Add:
# vote_smart:
#   email: YOUR_EMAIL
#   password: YOUR_PASSWORD
```

**Ballotpedia (via Exa):** Needs Exa API key configured in credentials.

**CA SOS / SF Elections:** No credentials needed.

## Auto-Discovery Pipeline

The primary way election data enters the system is via **auto-discovery**, which scans all 4 sources and imports data as `verified: false` for admin review.

### How it works

```
┌─────────────────────────────────────────────────────────────────┐
│                    ElectionDiscoveryService                      │
├─────────────────────────────────────────────────────────────────┤
│  Stage 1: Vote Smart — elections, candidates, measures          │
│  Stage 2: Ballotpedia — URL discovery via Exa search            │
│  Stage 3: SF Elections — SODA ballot props                      │
│  Stage 4: CA SOS — statewide + SF ballot measures               │
│                                                                 │
│  All imports go through ElectionImportService (verified: false)  │
│  DiscoverySource tracks URLs for re-scanning                    │
│  Diff computed before/after for email notifications              │
└─────────────────────────────────────────────────────────────────┘
```

### Discovery Commands

```bash
# Run discovery (default: CA, current year)
bin/rails election_data:discover

# Specify year and states
YEAR=2028 STATES=CA bin/rails election_data:discover

# Show status (pending counts, last run, API config)
bin/rails election_data:status
```

### Cron Schedule

`ElectionDiscoveryJob` runs every 3 days (2am PT) via `config/recurring.yml`. Uses `CronRunnable` for tracking + Sentry check-ins.

### Admin Approval Flow

1. Discovery imports data as `verified: false`
2. Admins review at `/admin/election_discovery`
3. Approve/reject individual items or bulk-approve per election
4. Approved items trigger `ElectionEnrichmentJob` for AI content generation
5. Only `verified: true` items appear in the voter guide

### Chat Tool

Admins can trigger discovery and manage pending items via chat:
- "Scan for new election data" → `ElectionDiscoveryTool` (scan action)
- "Show pending election items" → (pending action)
- "Approve all pending races" → (approve action)

## Legacy Sync (Deprecated)

`ElectionSyncService` and `election_data:sync` still exist but are deprecated. Use `election_data:discover` instead.

### Sync Modes (legacy)

Mode is auto-detected from `(election.date - today)`:

| Condition | Mode | Vote Smart | CA SOS | SF Elections |
|-----------|------|------------|--------|--------------|
| No upcoming election | `:idle` | skip | skip | skip |
| > 45 days out | `:normal` | sync | skip | sync |
| 1-45 days out | `:pre_election` | sync | daily | sync |
| Election day | `:election_day` | skip | every 30 min | skip |
| 1-14 days after | `:counting` | skip | every 6 hours | skip |
| > 14 days after | `:certified` | skip | one final sync | skip |

## Fixture Management

Frozen JSON fixtures in `test/fixtures/files/election_api/` capture real API responses for offline testing and schema drift detection.

```bash
# Check if live APIs match stored fixtures (read-only, CI-safe)
bin/rails election_fixtures:check

# Capture fresh fixtures (overwrites existing)
bin/rails election_fixtures:capture              # All sources
bin/rails election_fixtures:capture[vote_smart]  # Single source
bin/rails election_fixtures:capture[ca_sos]
bin/rails election_fixtures:capture[sf_elections]
```

Each source directory has a `CAPTURED.md` with capture date, endpoint URLs, and known quirks.

## API Change Detection

Smoke tests double as schema drift detectors:

```bash
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /ca_sos/
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /sf_elections/
API_SMOKE=1 bin/test-lane test/smoke/election_apis_test.rb -n /vote_smart/
```

Output shows `[PASS]` or `[API CHANGE DETECTED]` with specific key differences.

**When drift is detected:**
1. Run `bin/rails election_fixtures:capture[source]` to update fixtures
2. Review the diff — is it a new field (harmless) or removed/renamed field (breaking)?
3. Update the service parser if needed
4. Run ingestion tests to verify: `bin/test-lane test/services/{source}_service_test.rb`

## Known API Quirks

**CA Secretary of State:**
- ALL numeric values returned as strings (`"63.5"` not `63.5`) — services cast with `safe_int`/`safe_decimal`
- Data only available during/after elections — returns empty/404 otherwise
- Status endpoint keyed by county name (58 counties + "statewide")
- Timestamps contain HTML entities

**SF Elections SODA:**
- Vote counts are comma-formatted strings (`"158,391"`) — services strip commas
- Percentages are 0-1 fractions (`0.704`) not percentages — services multiply by 100
- Year filtering uses `$where=year='YYYY'` (string column, not date)
- Always include `$limit` param to avoid unbounded queries

**Vote Smart (new REST API):**
- Base URL: `https://app.votesmart-api.org` (no `/api` prefix)
- JWT auth: POST `/auth/login` with email/password, returns `access_token`
- Token cached per-instance, auto-refreshes on 401
- Typed exceptions: `VoteSmartAuthError` (401), `VoteSmartRateLimitError` (429), `VoteSmartNotFoundError` (404)
- Paginated responses: `data[]` + `meta.lastPage`
- 0.5s delay between calls recommended (configurable via `VOTE_SMART_DELAY` env var)
- Some candidates have no ratings (404 → empty array, not error)

## Architecture

```
┌──────────────────────────┐
│   ElectionDiscoveryJob   │  CronRunnable (every 3 days)
│   (cron orchestrator)    │
└───────────┬──────────────┘
            │
┌───────────▼──────────────┐
│ ElectionDiscoveryService │  4-stage orchestrator
│  (Vote Smart, Ballotpedia│
│   SF SODA, CA SOS)       │
└───────────┬──────────────┘
            │
┌───────────▼──────────────┐
│  ElectionImportService   │  DB writes (find_or_create)
│  (verified: false)       │  data_sources JSONB provenance
└───────────┬──────────────┘
            │
┌───────────▼──────────────┐
│  Admin Review            │  /admin/election_discovery
│  (approve/reject)        │  chat tool, bulk actions
└───────────┬──────────────┘
            │
┌───────────▼──────────────┐
│ ElectionEnrichmentJob    │  AI bios, summaries
│ (post-approval)          │  Vote Smart structured data
└──────────────────────────┘
```

| File | Purpose |
|------|---------|
| `app/services/concerns/http_json_client.rb` | Shared HTTP module |
| `app/services/concerns/discovery_normalizer.rb` | Office/name/measure normalization for dedup |
| `app/services/vote_smart_service.rb` | Vote Smart REST API client (JWT auth) |
| `app/services/ca_sos_service.rb` | CA SOS API parser |
| `app/services/sf_elections_service.rb` | SF Elections SODA parser |
| `app/services/election_discovery_service.rb` | 4-stage discovery orchestrator |
| `app/services/election_sync_service.rb` | Legacy sync orchestrator (deprecated) |
| `app/services/sync_mode_resolver.rb` | Auto-detects sync mode from election date |
| `app/services/election_import_service.rb` | DB writes (find_or_create, verified gate, data_sources) |
| `app/services/chat_tools/election_discovery_tool.rb` | Chat tool for admin discovery/approval |
| `app/jobs/election_discovery_job.rb` | CronRunnable job (every 3 days) |
| `app/jobs/election_enrichment_job.rb` | Post-approval AI content generation |
| `app/models/discovery_source.rb` | URL watchlist for re-scanning |
| `lib/tasks/election_data.rake` | Thin rake wrappers |
| `lib/tasks/election_fixtures.rake` | Fixture capture + check |

## When Things Break

1. **API returns empty/error:** Services return nil/empty arrays, don't crash. Check `result[:errors]` in discovery output.
2. **Schema changed:** Run smoke tests -> see drift -> update fixtures -> update parser.
3. **Vote Smart auth fails:** Check email/password in credentials. Token auto-refreshes on 401.
4. **CA SOS returns nothing:** Normal between elections. `fetch_status` returns `reporting_pct: nil`.
5. **SODA rate limited:** Increase delay or add app token (free registration at data.sfgov.org).
6. **Discovery finds duplicates:** Check `DiscoveryNormalizer` — fuzzy office matching may need tuning.
7. **Pending items piling up:** Check `/admin/election_discovery` for bulk approval.
