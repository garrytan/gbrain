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

### Auto-discovery pipeline (working)

Four-stage architecture with admin approval gate:

```
ElectionDiscoveryService (4 stages)
  → Vote Smart → Ballotpedia → SF Elections → CA SOS
  → ElectionImportService (verified: false)
  → Admin review → approve/reject
  → ElectionEnrichmentJob (AI bios + summaries)
```

**Parse services** (read-only, no DB writes):

| Service              | API                   | Status           | What it does                                             |
| -------------------- | --------------------- | ---------------- | -------------------------------------------------------- |
| `VoteSmartService`   | Vote Smart REST API   | JWT auth (email/password) | Elections, candidates, measures, bios, ratings |
| `CaSosService`       | CA Secretary of State | Working (public) | Statewide election status, ballot measures               |
| `SfElectionsService` | SF Elections SODA     | Working (public) | SF ballot propositions with vote counts                  |
| Ballotpedia (via Exa)| Exa search API        | Needs Exa key    | URL discovery for Ballotpedia pages                      |

**Discovery orchestrator:** `ElectionDiscoveryService` runs all 4 stages:
- Stage 1: Vote Smart — fetches elections, candidates (grouped by office/district), measures
- Stage 2: Ballotpedia — searches Exa for URLs, saves to `DiscoverySource` watchlist
- Stage 3: SF Elections SODA — fetches ballot props
- Stage 4: CA SOS — fetches statewide + SF ballot measures
- All imports go through `ElectionImportService` with `verified: false`
- Diff computed before/after for email notifications

**Legacy orchestrator:** `ElectionSyncService` still exists (deprecated) — imports as `verified: true`

### Rake tasks

```bash
# Run auto-discovery (default: CA, current year)
bin/rails election_data:discover

# Discovery with specific year/states
YEAR=2028 STATES=CA bin/rails election_data:discover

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

### Migrated chat tools from legacy Candidate to Person/Candidacy

The chat system has a `CandidateLookupTool` that references the old `Candidate` model (which still exists but is being replaced by `Person` + `Candidacy`). This needs to be updated to use the new models.

**Files to check:**

- `app/services/chat_tools/` — look for any tools referencing `Candidate`
- The tool should query `Person` and `Candidacy` instead
- Include race history, endorsement status, and bio from Vote Smart data

### Added election context to chat + digest systems

The chat agent and email digest should know about elections. This means:

- Adding election data to the chat system prompt or making it available via tools
- `ElectionPromptable` concern already exists (generates LLM-friendly election context)
- The digest emails could mention upcoming elections and GL endorsements

## Improvements that Could be Made

IMPORTANT - Matt Mahan isn't on ballotpedia; will need to manually add him into CA governor primary

Pull in more elections - currently just set up to pull in california-wide elections; but missing smaller ones like local bay area towns; school board.

Better candidate enrichment for bios - interest groups; campaign websites

Continuous enrichment - a job that constantly scrapes URLs / the web to get updates on candidates; whether they're still running; whether someone joined the race, etc.

Grow SF learnings

- How to vote instructions (GrowSF does this)
- Look at their wording and tone; they're a very popular SF voter guide and I'm sure we could learn from them.

Ensure voter guide is mobile friendly so pepole can literally pull it up on election day. Maybe we even text them the link on election day.

Explain why other people weren't endorsed

Ensure the SODA service check is live and running actively to pull in election results

Personalizing the bios - could be interesting to customize the endorsed candidates based on what we know about the users.

Vote Smart API Key - The Vote Smart enrichment pipeline is fully coded but needs an API key to work. Register at https://votesmart.org/share/api (free for civic use). Once you have it:

Populate more candidate data - The current DB has candidates from the prod backup but many are sparse (no bio, no photo, no policy positions). Options: VoteSmart; BallotReady (costs $5K/year), Manual admin entry. Full analysis in docs/RACES_AND_CAMPAIGNS.md

Restructuring The Inputs -> Something like this is needed for clarity:
User
Address =2341 Divisadero St, San Francisco, CA.
nation=United States
city=San Francisco
state=CA
us_congress=11
ca_senate=11
ca_assembly=19
city_district=2

Ballots:
election_id =electionid
identifier=nullable
title=title string
jurisdiction type and values (state=CA: city=San Francisco)
type=tax
status=on_ballot
Placed by = skip this entirely from now on
gen_summary
gl_endorsement_status
gl_endorsement_reasoning

Candidate
race = raceID
Full name
Party
Incumbent
gen_bio
gl_endorsement_status
gl_endorsement_reasoning

Race
Election
Candidates array
Jurisdiction type and values = (state=CA, us_congress=11)

Election
electionID
Date

### Turn on the feature flag in production

The `election_data` feature flag gates the Elections nav link. When the data and pages look good enough, flip it on in production:

```ruby
FeatureFlag.find_or_create_by!(name: "election_data").update!(enabled: true)
```

## Architecture overview

```
config/recurring.yml                     Cron schedule (every 3 days)
        |
app/jobs/election_discovery_job.rb       CronRunnable job
        |
app/services/election_discovery_service  4-stage orchestrator
        |
        ├─ Vote Smart (JWT REST API)
        ├─ Ballotpedia (Exa search → DiscoverySource watchlist)
        ├─ SF Elections SODA
        └─ CA SOS
        |
app/services/election_import_service.rb  Idempotent DB writes (verified: false)
        |
Admin approval (/admin/election_discovery, chat tool)
        |
app/jobs/election_enrichment_job.rb      AI bios + summaries (post-approval)
```

## Key files

| File                                              | What it does                              |
| ------------------------------------------------- | ----------------------------------------- |
| `config/routes.rb`                                | All election routes                       |
| `app/controllers/offices_controller.rb`           | Office pages                              |
| `app/controllers/candidates_controller.rb`        | Candidate profiles                        |
| `app/controllers/ballots_controller.rb`           | Ballot measures                           |
| `app/controllers/elections_controller.rb`          | Voter guide + ballot                      |
| `app/controllers/admin/elections_controller.rb`    | Admin election management + approval      |
| `app/controllers/admin/election_discovery_controller.rb` | Admin discovery dashboard           |
| `app/services/election_discovery_service.rb`      | 4-stage discovery orchestrator            |
| `app/services/election_import_service.rb`         | Idempotent DB import (verified gate)      |
| `app/services/vote_smart_service.rb`              | Vote Smart REST API client (JWT auth)     |
| `app/services/ca_sos_service.rb`                  | CA Secretary of State client              |
| `app/services/sf_elections_service.rb`             | SF Elections SODA client                  |
| `app/services/concerns/discovery_normalizer.rb`   | Office/name/measure normalization         |
| `app/services/chat_tools/election_discovery_tool.rb` | Chat tool for admin discovery/approval |
| `app/services/sync_mode_resolver.rb`              | Auto-detect sync frequency (legacy)       |
| `app/models/discovery_source.rb`                  | URL watchlist for re-scanning             |
| `app/models/concerns/election_promptable.rb`      | LLM context for elections                 |
| `app/jobs/election_discovery_job.rb`              | CronRunnable discovery job (every 3 days) |
| `app/jobs/election_enrichment_job.rb`             | Post-approval AI content generation       |
| `lib/tasks/election_data.rake`                    | Rake tasks                                |
| `db/seeds/elections_2024.rb`                      | 2024 election seed data                   |
| `db/seeds/elections_2026.rb`                      | 2026 upcoming election seed data          |
| `docs/RACES_AND_CAMPAIGNS.md`                     | Full design doc with data source analysis |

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
