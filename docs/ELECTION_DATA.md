# Election Data

**Purpose:** Election data APIs, sync modes, fixture management, and known quirks.
**When to read:** Before working on election data, Vote Smart, CA SOS, SF Elections APIs, or election sync.
**Last updated:** 2026-02-22

> This is the authoritative source for election data integration. CLAUDE.md links here.

## Overview

Three external APIs keep election data fresh. All are free/public. The hard problem isn't the HTTP calls — it's knowing when government APIs change, move, or break.

| Source | API | Auth | Cost | Rate Limits | Data Available |
|--------|-----|------|------|-------------|----------------|
| Vote Smart | `api.votesmart.org` | API key (query param) | Free (civic use) | ~1 req/s recommended | Always |
| CA Secretary of State | `api.sos.ca.gov` | None | Free | None documented | During/after elections only |
| SF Elections (SODA) | `data.sfgov.org` | None | Free | 1000 req/hour unauthenticated | Always (historical) |

## Credentials

**Vote Smart:** Register at votesmart.org/share/api, then:
```bash
EDITOR=vim bin/rails credentials:edit
# Add:
# vote_smart:
#   api_key: YOUR_KEY
```

**CA SOS / SF Elections:** No credentials needed.

## Sync Commands

```bash
# Auto-detect mode based on election date proximity
bin/rails election_data:sync

# Force a specific mode
SYNC_MODE=election_day bin/rails election_data:sync

# Kill file to stop gracefully
touch tmp/.kill.election_sync
```

**Sync log:** `log/election_sync.log`

## Sync Modes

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

**Vote Smart:**
- Deeply nested responses: `bio.candidate.firstName`, `candidateRating.rating[]`
- Error format: `{"error": {"errorMessage": "..."}}`
- 0.5s delay between calls recommended (configurable via `VOTE_SMART_DELAY` env var)
- Some candidates have no ratings (empty array is valid)

## Architecture

Services are **parse-only** — they return structured hashes and never write to DB. `ElectionSyncService` orchestrates the pipeline:

```
Live API → Service.fetch_*() → Parsed hash → ElectionSyncService → ElectionImportService → DB
```

| File | Purpose |
|------|---------|
| `app/services/concerns/http_json_client.rb` | Shared HTTP module (~15 lines) |
| `app/services/vote_smart_service.rb` | Vote Smart API parser |
| `app/services/ca_sos_service.rb` | CA SOS API parser |
| `app/services/sf_elections_service.rb` | SF Elections SODA parser |
| `app/services/election_sync_service.rb` | Orchestrator (calls services -> feeds to import) |
| `app/services/sync_mode_resolver.rb` | Auto-detects sync mode from election date |
| `app/services/election_import_service.rb` | DB writes (find_or_create) |
| `lib/tasks/election_data.rake` | Thin rake wrapper for sync |
| `lib/tasks/election_fixtures.rake` | Fixture capture + check |

## When Things Break

1. **API returns empty/error:** Services return nil/empty arrays, don't crash. Check `stats[:errors]` in sync output.
2. **Schema changed:** Run smoke tests -> see drift -> update fixtures -> update parser.
3. **Vote Smart key expired:** Re-register at votesmart.org, update credentials.
4. **CA SOS returns nothing:** Normal between elections. `fetch_status` returns `reporting_pct: nil`.
5. **SODA rate limited:** Increase delay or add app token (free registration at data.sfgov.org).
