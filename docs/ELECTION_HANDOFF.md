# Election Data System — Handoff Doc

> **Branch:** `election-candidate-info`
> **Version:** 0.25.0.1
> **Last updated:** 2026-02-18

## What we're building

Garry's List is adding election coverage so members can see who's running, what's on the ballot, and who GL endorses. The goal is a voter guide that helps Bay Area voters make informed choices aligned with GL's values (pro-housing, pro-business, pragmatic governance).

## What's done

### Data layer (fully working)

**Models:** Election, Office, Race, Person, Candidacy, BallotMeasure, Incumbent, Jurisdiction, District — all migrated, tested, seeded.

**Seeds:** Historical data for 2020, 2022, 2024 elections came from a prod DB backup. 2026 upcoming election is seeded in `db/seeds/elections_2026.rb` with preliminary races (Mayor, BOS D2/D4/D6/D8/D10, Governor, U.S. Senate) and placeholder ballot measures.

**Import service:** `ElectionImportService` provides idempotent `find_or_create_by!` methods for all election models. This is the single entry point for getting data into the DB — all sync services and seeds use it.

### Frontend pages (fully working, behind feature flag)

All pages are public (no auth required). Gated by `election_data` feature flag in the navbar.

| URL                    | Controller                      | What it shows                                                                   |
| ---------------------- | ------------------------------- | ------------------------------------------------------------------------------- |
| `/elections`           | `ElectionsController#index`     | Voter guide landing — GL endorsements, ballot measures, personalized ballot CTA |
| `/elections/ballot`    | `ElectionsController#ballot`    | Personalized ballot filtered by user's districts                                |
| `/elections/races/:id` | `ElectionsController#show_race` | Race detail with all candidates                                                 |
| `/offices`             | `OfficesController#index`       | All offices grouped by level (federal/state/local) with current incumbents      |
| `/offices/:slug`       | `OfficesController#show`        | Office detail (description, jurisdiction, current incumbent)                    |
| `/offices/:slug/races` | `OfficesController#races`       | Race history timeline for an office                                             |
| `/candidates/:slug`    | `CandidatesController#show`     | Person profile with race history and endorsement badges                         |
| `/ballots`             | `BallotsController#index`       | Ballot measures for upcoming election                                           |

301 redirects exist from old URLs (`/elections/races` -> `/offices`, etc.).

### Data sync pipeline (partially working)

Three-layer architecture:

```
Parse Services          ElectionImportService       DB
(return hashes)    -->  (find_or_create_by!)   -->  (models)
```

**Parse services** (read-only, no DB writes):

| Service              | API                   | Status           | What it does                                             |
| -------------------- | --------------------- | ---------------- | -------------------------------------------------------- |
| `VoteSmartService`   | Vote Smart REST API   | Needs API key    | Candidate bios, interest group ratings, candidate search |
| `CaSosService`       | CA Secretary of State | Working (public) | Statewide election status, SF ballot measures            |
| `SfElectionsService` | SF Elections SODA     | Working (public) | SF ballot propositions with vote counts                  |

**Orchestrator:** `ElectionSyncService` ties it all together:

- Auto-detects sync mode based on election proximity (`SyncModeResolver`)
- Calls parse services, feeds results to `ElectionImportService`
- Vote Smart enrichment: searches by last name + office to match `vote_smart_id`, then fetches bios and interest group ratings
- `SYNC_MODE=force` bypasses all mode checks for manual backfilling

### Rake tasks

```bash
# Full sync (auto-detects mode from election date)
bin/rails election_data:sync

# Force all sources regardless of mode
SYNC_MODE=force bin/rails election_data:sync

# Sync just SF ballot measures for a specific year
bin/rails "election_data:sync_measures[2024]"

# Show current data state + API key status
bin/rails election_data:status
```

### Tests

All 3869 tests pass. Test files for election features:

- `test/models/office_test.rb` (12 tests)
- `test/controllers/offices_controller_test.rb` (10 tests)
- `test/controllers/candidates_controller_test.rb` (5 tests)
- `test/controllers/ballots_controller_test.rb` (3 tests)
- `test/controllers/elections_controller_test.rb` (redirect tests + existing)
- `test/services/vote_smart_service_test.rb`
- `test/services/ca_sos_service_test.rb`
- `test/services/sf_elections_service_test.rb`
- `test/services/sync_mode_resolver_test.rb`
- `test/services/election_sync_service_test.rb`

Service tests use frozen JSON fixtures in `test/fixtures/api/` — run `bin/rails election_fixtures:verify` to check fixture integrity.

## Completed Remaining Tasks

### Admin UI for endorsements

Right now endorsements (`Candidacy.gl_endorsement`) can only be set via rails console or seeds. There should be an admin interface to:

- Set GL endorsement (endorsed / opposed / no_position) per candidacy
- Set GL reasoning text
- Set GL position on ballot measures (support / oppose / no_position)

This is important because Garry was upset when bogus endorsements appeared from seed data. Endorsements should ONLY come from admin input.

### Migrate chat tools from legacy Candidate to Person/Candidacy

The chat system has a `CandidateLookupTool` that references the old `Candidate` model (which still exists but is being replaced by `Person` + `Candidacy`). This needs to be updated to use the new models.

**Files to check:**

- `app/services/chat_tools/` — look for any tools referencing `Candidate`
- The tool should query `Person` and `Candidacy` instead
- Include race history, endorsement status, and bio from Vote Smart data

### District / address lookup for personalized ballot

`/elections/ballot` shows a personalized ballot based on the user's districts, but the district data (`User#districts` jsonb field) is sparsely populated. To make this useful:

- Need address -> district lookup (Google Civic API or Cicero API)
- Build UI for users to enter their address on `/elections`
- Map address to districts and store on user

I ran this backfill script; it caught like 700 of the 800 folks with addresses. The other addresses were too vague (ex. just a city; or a country).

## What needs to be done next

### 1. Vote Smart API key

The Vote Smart enrichment pipeline is fully coded but needs an API key to work. Register at https://votesmart.org/share/api (free for civic use). Once you have it:

```bash
bin/rails credentials:edit
```

Add:

```yaml
vote_smart:
  api_key: YOUR_KEY_HERE
```

Then `SYNC_MODE=force bin/rails election_data:sync` will enrich all candidates in the upcoming election with bios and interest group ratings.

**Note:** Garry tried to get a key and said it wasn't straightforward. The registration page may require follow-up. This is not blocking other work.

### 3. Add election context to chat + digest systems

The chat agent and email digest should know about elections. This means:

- Adding election data to the chat system prompt or making it available via tools
- `ElectionPromptable` concern already exists (generates LLM-friendly election context)
- The digest emails could mention upcoming elections and GL endorsements

### 5. Populate more candidate data

The current DB has candidates from the prod backup but many are sparse (no bio, no photo, no policy positions). Options:

- **Vote Smart** (free, once API key works) — bios, ratings, photos
- **BallotReady** (~$5k/yr) — comprehensive local race data down to school board level
- **Manual admin entry** — for candidates Vote Smart doesn't cover

See `docs/RACES_AND_CAMPAIGNS.md` for the full data source analysis and API comparison.

### 7. Turn on the feature flag in production

The `election_data` feature flag gates the Elections nav link. When the data and pages look good enough, flip it on in production:

```ruby
FeatureFlag.find_or_create_by!(name: "election_data").update!(enabled: true)
```

## Architecture overview

```
db/seeds/elections_*.rb          Seed data (historical + upcoming)
                                        |
                                        v
app/services/election_import_service.rb  Idempotent DB writes
        ^           ^           ^
        |           |           |
vote_smart_     ca_sos_     sf_elections_
service.rb      service.rb   service.rb      Parse-only (return hashes)
        ^           ^           ^
        |           |           |
app/services/election_sync_service.rb    Orchestrator
        ^
        |
lib/tasks/election_data.rake             Rake tasks
```

**Controllers:** `OfficesController`, `CandidatesController`, `BallotsController`, `ElectionsController`

**Key models:**

- `Election` — has_many races, ballot_measures. Scopes: `upcoming`, `past`
- `Office` — has slug (e.g., "sf-mayor"), belongs_to jurisdiction
- `Race` — belongs_to election + office, has_many candidacies
- `Person` — has slug, has_many candidacies (across elections)
- `Candidacy` — join between Race and Person. Has `gl_endorsement` enum, `gl_reasoning`, `policy_positions` jsonb
- `BallotMeasure` — belongs_to election. Has `gl_position`, `gl_reasoning`, vote counts

## Key files

| File                                         | What it does                              |
| -------------------------------------------- | ----------------------------------------- |
| `config/routes.rb:35-56`                     | All election routes                       |
| `app/controllers/offices_controller.rb`      | Office pages                              |
| `app/controllers/candidates_controller.rb`   | Candidate profiles                        |
| `app/controllers/ballots_controller.rb`      | Ballot measures                           |
| `app/controllers/elections_controller.rb`    | Voter guide + ballot                      |
| `app/services/election_import_service.rb`    | Idempotent DB import                      |
| `app/services/election_sync_service.rb`      | Sync orchestrator                         |
| `app/services/vote_smart_service.rb`         | Vote Smart API client                     |
| `app/services/ca_sos_service.rb`             | CA Secretary of State client              |
| `app/services/sf_elections_service.rb`       | SF Elections SODA client                  |
| `app/services/sync_mode_resolver.rb`         | Auto-detect sync frequency                |
| `app/models/concerns/election_promptable.rb` | LLM context for elections                 |
| `lib/tasks/election_data.rake`               | Rake tasks                                |
| `db/seeds/elections_2024.rb`                 | 2024 election seed data                   |
| `db/seeds/elections_2026.rb`                 | 2026 upcoming election seed data          |
| `docs/RACES_AND_CAMPAIGNS.md`                | Full design doc with data source analysis |

## Running things locally

```bash
# Start dev server
bin/dev

# Check current data state
bin/rails election_data:status

# Run tests
bin/test-lane

# Visit pages (with feature flag on)
# http://localhost:3000/elections
# http://localhost:3000/offices
# http://localhost:3000/candidates/daniel-lurie
# http://localhost:3000/ballots
```
