# Races & Campaigns System

> **Status:** Planning document for systematic election data ingestion and user engagement.

## Overview

Garry's List needs a comprehensive races and campaigns system serving four user experiences:

1. **Chat + RAG** - Tools to look up everything about races and candidates
2. **Browse /elections** - Personalized ontology: Local → State → National
3. **Push/Email** - Event-driven engagement with interest capture
4. **Affinity-based content** - Promote allies, counter opponents

---

## Architecture Decisions

### AD-1: Polymorphic Channels ✅

**Decision:** Channel becomes a polymorphic subscription target backed by Issue, Race, Person, or BallotMeasure.

**Rationale:**
- Users subscribe to things they care about (races, candidates, issues)
- Channels already have content classification infrastructure
- Avoids creating parallel subscription systems

**Implementation:**
```ruby
# Migration
add_column :channels, :channelable_type, :string
add_column :channels, :channelable_id, :bigint
add_index :channels, [:channelable_type, :channelable_id], unique: true
```

### AD-2: Subscription Cascade ✅

**Decision:** Following a candidate automatically subscribes to all their races.

**Rationale:**
- If you care about Matt Mahan, you care about races he's in
- Reduces friction for users
- Makes push targeting simpler

**Not cascaded:** Following a race does NOT subscribe to all candidates (too noisy).

### AD-3: Votable vs Interest Subscriptions ✅

**Decision:** Two subscription sources: geographic (votable) and explicit (interest).

**Rationale:**
- Nevada millionaire still cares about CA wealth tax candidates
- Votable = auto-subscribed from address, can unsubscribe
- Interest = explicit follow, never auto-unsubscribed

### AD-4: Data Source Strategy ✅

**Decision:** BallotReady ($5k) + Vote Smart (free) + Official Sources (free)

| Source | Purpose | Cost |
|--------|---------|------|
| **BallotReady** | Core race/candidate data, LOCAL coverage | $5k/yr |
| **Vote Smart** | Voting records, interest group ratings, policy positions | Free |
| **CA SOS** | Official statewide results | Free |
| **SF Elections** | Official SF results, RCV data | Free |
| **Google Civic** | Address → district lookup | Free |

**Rationale:**
- BallotReady has school board, local races that are impossible to scrape
- Vote Smart has 32 years of voting records + interest group ratings for affinity
- Official sources for certified results

### AD-5: Affinity Score Auto-Population ✅

**Decision:** Use Vote Smart interest group ratings to auto-calculate `gl_affinity`.

**Rationale:**
- Interest groups like CA YIMBY, Chamber of Commerce, etc. align with GL values
- Their candidate scorecards are objective (based on votes)
- Saves manual scoring of every candidate

**Implementation:**
```ruby
# Map interest groups to GL alignment weight
ALIGNED_SIGS = {
  "CA YIMBY" => 1.0,        # 100% aligned
  "SF Chamber" => 0.8,       # 80% aligned
  "Sierra Club" => 0.3,      # 30% aligned (sometimes)
  "DSA" => -1.0,             # Inversely aligned
}

def compute_gl_affinity_from_ratings(candidate_id)
  ratings = VoteSmartService.get_candidate_ratings(candidate_id)

  weighted_sum = 0
  weight_total = 0

  ratings.each do |rating|
    if weight = ALIGNED_SIGS[rating.sig_name]
      # Rating is 0-100, convert to contribution
      contribution = (rating.score - 50) * 2 * weight  # -100 to +100
      weighted_sum += contribution
      weight_total += weight.abs
    end
  end

  (weighted_sum / weight_total).round.clamp(-100, 100)
end
```

### AD-6: Address Collection UX ✅

**Decision:** Collect address/ZIP/cross-streets at top of /elections and /issues pages.

**Rationale:**
- Chat isn't primary entry point anymore
- Users need personalized race lists
- Some users are privacy-conscious → support cross-streets

**Implementation:** Google Places API for autocomplete + geocoding.

---

## Implementation Spec

## Core Architecture: Polymorphic Channels

**Key Insight:** Channel = anything a user can virtually subscribe to.

Channels aren't just content buckets—they're subscription targets backed by different entity types.

### The Model

```ruby
class Channel < ApplicationRecord
  # Polymorphic: backed by Issue, Race, Person, or nothing (pure topic)
  belongs_to :channelable, polymorphic: true, optional: true

  enum :channel_type, [:issue, :race, :candidate, :proposition, :topic]

  # Content classification (existing)
  has_many :post_classifications
  has_many :posts, through: :post_classifications

  # User subscriptions (new)
  has_many :user_subscriptions
  has_many :subscribers, through: :user_subscriptions, source: :user
end

class Issue < ApplicationRecord
  has_one :channel, as: :channelable, dependent: :destroy
  after_create :create_channel!
end

class Race < ApplicationRecord
  has_one :channel, as: :channelable, dependent: :destroy
  after_create :create_channel!

  has_many :candidacies
  has_many :candidates, through: :candidacies, source: :person
end

class Person < ApplicationRecord
  has_one :channel, as: :channelable, dependent: :destroy
  after_create :create_channel!

  has_many :candidacies
  has_many :races, through: :candidacies

  # GL's view of this politician (-100 to 100)
  # See docs/meta/AFFINITY_SCORES.md for scale definition
  attribute :gl_affinity, :integer, default: 0
end

class BallotMeasure < ApplicationRecord
  has_one :channel, as: :channelable, dependent: :destroy
  after_create :create_channel!
end
```

### Subscription Cascade Logic

```ruby
class UserSubscription < ApplicationRecord
  belongs_to :user
  belongs_to :channel

  enum :status, [:active, :muted, :unsubscribed]
  enum :source, [:explicit, :votable, :cascaded]

  # Track engagement for targeting
  attribute :last_engaged_at, :datetime
  attribute :engagement_count, :integer, default: 0
end

# Following a candidate = following all their races
class Person < ApplicationRecord
  def subscribe_user!(user)
    # Subscribe to person's channel
    user.subscriptions.find_or_create_by!(channel: channel) do |sub|
      sub.source = :explicit
    end

    # Cascade to all their races
    races.each do |race|
      user.subscriptions.find_or_create_by!(channel: race.channel) do |sub|
        sub.source = :cascaded
      end
    end
  end
end

# Following a race = just the race (not all candidates)
class Race < ApplicationRecord
  def subscribe_user!(user)
    user.subscriptions.find_or_create_by!(channel: channel) do |sub|
      sub.source = :explicit
    end
  end
end
```

---

## User District & Votability

### Votable vs Interest-Based Subscriptions

Users have two types of race relationships:
1. **Votable** - Races in their districts (from address)
2. **Interest** - Races they explicitly care about (Nevada millionaire → CA wealth tax)

```ruby
class User < ApplicationRecord
  has_many :user_districts
  has_many :districts, through: :user_districts
  has_many :subscriptions, class_name: "UserSubscription"

  # Races user can vote in (geographic)
  def votable_races
    Race.joins(:district).where(district: districts)
  end

  # Auto-subscribe to votable races on address update
  def sync_votable_subscriptions!
    votable_races.includes(:channel).find_each do |race|
      subscriptions.find_or_create_by!(channel: race.channel) do |sub|
        sub.source = :votable
        sub.status = :active
      end
    end
  end

  # All races user should see (votable + explicit interest - unsubscribed)
  def relevant_races
    subscribed_channel_ids = subscriptions.where.not(status: :unsubscribed)
                                          .pluck(:channel_id)

    Race.joins(:channel)
        .where(channels: { id: subscribed_channel_ids })
        .or(Race.where(id: votable_races))
  end
end

class UserDistrict < ApplicationRecord
  belongs_to :user
  belongs_to :district
  # Created when user provides address
end
```

### Address Collection

Collect at top of `/elections` and `/issues` pages:

```
┌─────────────────────────────────────────────────────────────┐
│ Show me what I can vote on                                  │
│                                                             │
│ [Enter address, ZIP, or cross streets         ] [Find →]   │
│                                                             │
│ Examples: "123 Main St, SF" · "94110" · "16th and Mission" │
└─────────────────────────────────────────────────────────────┘
```

**Implementation:**

```ruby
class AddressLookupService
  def initialize(query)
    @query = query.strip
  end

  def lookup
    return zip_lookup if zip_only?

    # Google Places Autocomplete for addresses/cross streets
    result = GooglePlacesClient.autocomplete(@query,
      types: "address",
      components: { country: "us" }
    )

    return nil unless result

    {
      formatted: result.formatted_address,
      lat: result.geometry.location.lat,
      lng: result.geometry.location.lng
    }
  end

  def find_districts(lat:, lng:)
    # PostGIS point-in-polygon lookup
    District.contains_point(lat, lng)
  end

  private

  def zip_only?
    @query.match?(/^\d{5}(-\d{4})?$/)
  end

  def zip_lookup
    # Use ZIP centroid as approximation
    zip = ZipCode.find_by(code: @query[0..4])
    return nil unless zip

    { formatted: zip.code, lat: zip.lat, lng: zip.lng }
  end
end
```

---

## Push/Email & Interest Signals

### Capturing Interest

Every push/email includes interest capture:

```
[Email about CA Governor race]

Are you interested in this race?
[Yes, keep me updated] [Not interested]
```

Clicks recorded as:

```ruby
class RaceInterestClick < ApplicationRecord
  belongs_to :user
  belongs_to :race

  enum :response, [:interested, :not_interested]

  # Track source for analytics
  attribute :source, :string  # "email", "push", "browse"
  attribute :campaign_id, :string
end

# On click, update subscription status
def record_interest!(user, race, response)
  click = RaceInterestClick.create!(user: user, race: race, response: response)

  subscription = user.subscriptions.find_by(channel: race.channel)

  if response == :interested
    subscription&.update!(status: :active) ||
      race.subscribe_user!(user)
  else
    subscription&.update!(status: :unsubscribed)
  end
end
```

### Push Targeting Logic

```ruby
class PushTargetingService
  def users_for_race(race)
    User
      .joins(:districts)
      .left_joins(:subscriptions)
      # Can vote in this race
      .where(districts: { id: race.district_id })
      # OR explicitly interested
      .or(User.where(id: interested_user_ids(race)))
      # Exclude unsubscribed
      .where.not(id: unsubscribed_user_ids(race))
  end

  def should_push?(user, race)
    # Priority 1: Votable + not unsubscribed
    if user.votable_races.include?(race)
      return !user.subscriptions.unsubscribed.exists?(channel: race.channel)
    end

    # Priority 2: Explicit interest
    if user.subscriptions.active.exists?(channel: race.channel)
      return true
    end

    # Priority 3: Cascaded (follows candidate in this race)
    if user.subscriptions.cascaded.exists?(channel: race.channel)
      return true
    end

    # Priority 4: Try to get them interested (limited attempts)
    if should_try_engagement?(user, race)
      return true
    end

    false
  end

  private

  def should_try_engagement?(user, race)
    # Only try if:
    # 1. They haven't explicitly said no
    # 2. We haven't tried more than 2 times
    # 3. Race aligns with their affinity

    explicit_no = RaceInterestClick.exists?(
      user: user, race: race, response: :not_interested
    )
    return false if explicit_no

    attempt_count = RaceInterestClick.where(user: user, race: race).count
    return false if attempt_count >= 2

    # Only push if race has candidate matching user's affinity
    race.has_candidate_matching_affinity?(user)
  end
end
```

---

## Affinity System

### Existing Implementation

The -100 to 100 affinity scale already exists for Organizations and ContentSources:

| Model | Field | Usage |
|-------|-------|-------|
| `Organization` | `gl_affinity_score` | Score for political groups, PACs, advocacy orgs |
| `ContentSource` | `affinity_score` | Scored by `AffinityScoreAgent` based on content |
| `XAccount` | `affinity_score` | Inherited from organization (Garry = 100) |

**Classification thresholds** (from `Organization#affinity_classification`):
- 75-100: `strong_ally`
- 50-74: `aligned`
- 25-49: `weak_ally`
- 0-24: `neutral`
- -49 to -1: `opposed`
- -100 to -50: `strong_opposition`

### GL Affinity for Politicians (New)

Extend the same scale to Person model:

| Score | Meaning | Example |
|-------|---------|---------|
| 100 | Strongly ally | Matt Mahan |
| 50 | Ally | Brooke Jenkins |
| 0 | Neutral/Unknown | New candidates |
| -50 | Opponent | |
| -95 | Strongly oppose | Jackie Fielder |

```ruby
class Person < ApplicationRecord
  # -100 to 100
  attribute :gl_affinity, :integer, default: 0

  validates :gl_affinity, numericality: {
    greater_than_or_equal_to: -100,
    less_than_or_equal_to: 100
  }

  scope :allies, -> { where("gl_affinity > 25") }
  scope :opponents, -> { where("gl_affinity < -25") }
  scope :neutral, -> { where(gl_affinity: -25..25) }

  def ally?
    gl_affinity > 25
  end

  def opponent?
    gl_affinity < -25
  end
end
```

### User Affinity

Users have an affinity score reflecting alignment with GL:

```ruby
class User < ApplicationRecord
  # Computed from:
  # 1. Stated positions vs our positions
  # 2. Engagement with endorsed content
  # 3. Explicit agree/disagree signals

  def affinity_with_gl
    # Returns -100 to 100
    compute_affinity_score
  end

  def aligned?
    affinity_with_gl > 25
  end

  private

  def compute_affinity_score
    score = 0

    # Position alignment (from user profile)
    score += position_alignment_score  # -50 to 50

    # Engagement signals
    score += engagement_alignment_score  # -25 to 25

    # Explicit signals
    score += explicit_alignment_score  # -25 to 25

    score.clamp(-100, 100)
  end
end
```

### Affinity-Based Content

```ruby
class Race < ApplicationRecord
  def has_candidate_matching_affinity?(user)
    if user.aligned?
      # Push if we have an endorsed candidate
      candidacies.exists?(gl_endorsement: :endorsed)
    else
      # For misaligned users, still push for awareness
      # but maybe different framing
      true
    end
  end

  def content_for_user(user)
    if user.aligned?
      # Lead with our endorsement
      "We endorse #{gl_endorsed_candidate.name}"
    else
      # Lead with information
      "Key race: #{to_s}"
    end
  end
end
```

---

## Browse Experience: /elections

### Personalized Ontology

Order by relevance to user:
1. **Local** - Their supervisor district, city races
2. **State** - Their assembly, senate, statewide
3. **National** - Their congressional district, federal

```ruby
class ElectionsController < ApplicationController
  def index
    @needs_address = current_user&.districts&.empty?

    if @needs_address
      @featured_races = Race.featured.includes(:channel, :candidacies)
    else
      @races_by_level = {
        local: current_user.votable_races.local.with_content,
        state: current_user.votable_races.state.with_content,
        federal: current_user.votable_races.federal.with_content
      }
    end

    @upcoming_election = Election.upcoming.first
  end
end
```

### Race Scopes

```ruby
class Race < ApplicationRecord
  scope :local, -> {
    joins(:office).where(offices: { level: [:municipal, :county] })
  }
  scope :state, -> {
    joins(:office).where(offices: { level: :state })
  }
  scope :federal, -> {
    joins(:office).where(offices: { level: :federal })
  }

  scope :with_content, -> {
    joins(:channel)
      .where("channels.id IN (SELECT channel_id FROM post_classifications)")
      .or(joins(:candidacies).where(candidacies: { gl_endorsement: :endorsed }))
  }

  scope :featured, -> {
    # Races Garry tweets about most
    order(content_score: :desc).limit(12)
  }

  def content_score
    # Precomputed or calculated
    (channel&.posts&.count || 0) * 10 +
    x_post_mentions_count +
    (has_endorsement? ? 50 : 0)
  end
end
```

---

## Chat Tools

### Race Lookup Tool

```ruby
class RaceLookupTool < ChatTools::BaseTool
  def name = "lookup_race"

  def input_schema
    {
      type: "object",
      properties: {
        race_name: { type: "string", description: "Race name or office" },
        year: { type: "integer", description: "Election year" },
        jurisdiction: { type: "string", description: "City, county, or state" }
      },
      required: ["race_name"]
    }
  end

  def execute(race_name:, year: nil, jurisdiction: nil)
    race = find_race(race_name, year, jurisdiction)
    return "Race not found" unless race

    format_race_details(race)
  end

  private

  def format_race_details(race)
    <<~DETAILS
      #{race.to_s}
      Election: #{race.election.name} (#{race.election.date})
      Status: #{race.status}

      Candidates:
      #{race.candidacies.map { |c| format_candidacy(c) }.join("\n")}

      #{race.has_endorsement? ? "GL Endorsement: #{race.gl_endorsed_candidate.name}" : "GL: No endorsement yet"}

      #{race.channel&.summary.presence || "No summary available."}
    DETAILS
  end
end
```

### Candidate Lookup Tool (Updated)

```ruby
class CandidateLookupTool < ChatTools::BaseTool
  def name = "lookup_candidate"

  def execute(name:, race: nil)
    person = Person.find_by_fuzzy_name(name)
    return "Candidate not found" unless person

    <<~DETAILS
      #{person.name} (#{person.party})

      GL Affinity: #{affinity_label(person.gl_affinity)}

      Current/Recent Races:
      #{person.candidacies.recent.map { |c| format_candidacy(c) }.join("\n")}

      #{person.bio.presence || "No bio available."}

      Website: #{person.website}
    DETAILS
  end

  private

  def affinity_label(score)
    case score
    when 50..100 then "Strong ally"
    when 25..49 then "Ally"
    when -24..24 then "Neutral"
    when -49..-25 then "Opponent"
    else "Strong opponent"
    end
  end
end
```

---

## Rake Tasks

### Mirroring x.rake Pattern

```
Stage 1: FETCH → Get election data from sources, cache locally
Stage 2: SYNC → Create/update Race, Candidacy, BallotMeasure records
Stage 3: CHANNELS → Create/update polymorphic channels
Stage 4: LINK → Link existing posts to channels
Stage 5: SUMMARIZE → Generate channel summaries
```

### Task Definitions

```ruby
# lib/tasks/elections.rake

namespace :elections do
  # === CRON TASKS (Production) ===

  desc "Full election sync pipeline (run daily)"
  task cron: :environment do
    Rake::Task["elections:fetch"].invoke
    Rake::Task["elections:sync"].invoke
    Rake::Task["elections:channels"].invoke
    Rake::Task["elections:summarize"].invoke
  end

  # === DEBUG TASKS (Development) ===

  desc "Debug: Full pipeline with verbose output"
  task :debug, [:election_date] => :environment do |t, args|
    date = args[:election_date] || "2024-11-05"

    ENV["ELECTION_DATE"] = date
    ENV["VERBOSE"] = "true"

    %w[fetch sync channels link_posts summarize].each do |task|
      Rake::Task["elections:#{task}"].invoke
    end
  end

  # === INDIVIDUAL STAGES ===

  desc "Fetch election data from external sources"
  task fetch: :environment do
    ElectionFetchService.new(
      date: ENV["ELECTION_DATE"],
      verbose: ENV["VERBOSE"] == "true"
    ).fetch_all
  end

  desc "Sync fetched data to database"
  task sync: :environment do
    ElectionSyncService.new(
      date: ENV["ELECTION_DATE"],
      verbose: ENV["VERBOSE"] == "true"
    ).sync_all
  end

  desc "Create/update channels for races and candidates"
  task channels: :environment do
    verbose = ENV["VERBOSE"] == "true"

    # Channels for races
    Race.includes(:election, :office, :district)
        .where.missing(:channel)
        .find_each do |race|
      puts "Creating channel for race: #{race}" if verbose
      race.create_channel!
    end

    # Channels for notable candidates
    Person.where("gl_affinity != 0")
          .where.missing(:channel)
          .find_each do |person|
      puts "Creating channel for person: #{person.name}" if verbose
      person.create_channel!
    end
  end

  desc "Link existing posts to race/candidate channels"
  task link_posts: :environment do
    ClassifyPostsJob.perform_now(replace: false)
  end

  desc "Generate summaries for race channels"
  task summarize: :environment do
    Channel.where(channel_type: [:race, :candidate])
           .joins(:posts)
           .distinct
           .find_each do |channel|
      puts "Summarizing: #{channel.display_name}"
      ChannelSummaryJob.perform_now(channel.id)
    end
  end

  # === UTILITY TASKS ===

  desc "Show election stats"
  task stats: :environment do
    puts "\n=== ELECTION STATS ===\n"

    Election.upcoming.each do |e|
      puts "\n#{e.name} (#{e.date})"
      puts "  Races: #{e.races.count}"
      puts "  With channels: #{e.races.joins(:channel).count}"
      puts "  With endorsements: #{e.races.joins(:candidacies).where(candidacies: { gl_endorsement: :endorsed }).distinct.count}"
      puts "  Ballot measures: #{e.ballot_measures.count}"
    end
  end

  desc "Backfill historical election"
  task :backfill, [:date] => :environment do |t, args|
    date = args[:date] or raise "Usage: rake elections:backfill[2020-11-03]"

    puts "Backfilling election: #{date}"
    ElectionBackfillService.new(date: date).run
  end
end
```

---

## Data Sources & Ingestion

### Paid APIs (Recommended for Comprehensive Data)

| Provider | Data | Pricing | Notes |
|----------|------|---------|-------|
| [**Ballotpedia**](https://ballotpedia.org/Ballotpedia:Buy_Political_Data) | Candidates, races, bios, positions, districts | Contact for quote | Gold standard for candidate data. Daily updates. Covers state leg, exec, congressional + top 100 cities |
| [**BallotReady**](https://organizations.ballotready.org/ballotready-api) | Candidates, measures, officeholders, positions, endorsements | Starting ~$5k | Best for LOCAL races down to school board. GraphQL API. 3-week free trial |
| [**Democracy Works**](https://data.democracy.works/api-info) | Elections, dates, deadlines, voting info, ballot data | Enterprise (contact) | Won 2024 Best Data API. Covers all jurisdictions >5k population |
| [**L2 Political**](https://www.l2-data.com/) | Voter files, demographics, consumer data | ~$0.25/record | 600+ fields. CA updated every 30-60 days. Good for targeting |

### Free APIs & Official Sources

| Source | Data | Format | Notes |
|--------|------|--------|-------|
| [**Google Civic API**](https://developers.google.com/civic-information) | Representatives, polling places, elections | REST/JSON | Free. Good for address→district lookup |
| [**Vote Smart**](https://api.votesmart.org/docs/) | Bios, voting records, ratings, positions | REST/JSON | **FREE. Excellent.** 32 years of data. See details below. |
| [**FEC/OpenFEC**](https://api.open.fec.gov/developers/) | Federal campaign finance | REST/JSON | Free. Candidates, committees, contributions, expenditures |
| [**CA Secretary of State**](https://www.sos.ca.gov/elections) | Statewide races, results, ballot measures | [API](https://cms.cdn.sos.ca.gov/media/3-api-documentation-v19.pdf) + bulk | Official election night data feed |
| [**SF Elections**](https://sfelections.org/tools/election_data/) | SF races, RCV results, cast vote records | JSON/Excel/PDF | Official. Historical data back to 2015 |

### Vote Smart API Deep Dive

[Vote Smart](https://api.votesmart.org/docs/) is underrated - **free** with comprehensive data:

| Endpoint Class | Methods | What You Get |
|----------------|---------|--------------|
| `CandidateBio` | `getBio`, `getDetailedBio`, `getAddlBio` | Birth info, education, profession, org memberships |
| `Candidates` | `getByOfficeState`, `getByDistrict`, `getByZip` | Candidate lookup by office, district, location |
| `Officials` | `getStatewide`, `getByOfficeState`, `getByZip` | Current officeholders |
| `Rating` | `getCategories`, `getSigList`, `getCandidateRating` | **Interest group ratings** (NRA, ACLU, Sierra Club scores) |
| `Votes` | `getBill`, `getBillsByOfficialYearOffice` | **Voting records**, bill sponsors, vetoes |
| `NPAT` | `getNpat` | **Political Courage Test** - self-reported policy positions |
| `Committee` | `getCommitteeMembers` | Committee assignments |
| `Election` | `getElectionByYearState`, `getStageCandidates` | Elections with primary/general stages |
| `Measure` | `getMeasuresByYearState`, `getMeasure` | Ballot measures with summaries |
| `Local` | `getCounties`, `getCities`, `getOfficials` | Local government officials |

**Key Value for GL:**
- `Rating.getCandidateRating` → Interest group scorecards can auto-populate affinity scores
- `NPAT.getNpat` → Policy positions for candidate comparison
- `Votes` → Voting record analysis for incumbents
- 32 years of historical data

**Limitations:**
- Coverage varies for local races (better for state/federal)
- NPAT response rates vary (not all candidates complete it)

### Deprecated/Limited

| Source | Status | Alternative |
|--------|--------|-------------|
| [**OpenSecrets**](https://www.opensecrets.org/open-data) | API discontinued April 2025 | Bulk data still available; contact for custom solutions |

### Data Source Strategy

**Tier 1 - Core Election Data (Recommend: Ballotpedia or BallotReady)**
- Candidate names, parties, incumbency
- Race definitions (office, district, election date)
- Candidate bios, websites, social links
- Policy positions and endorsements

**Tier 2 - Official Results (Free)**
- CA SOS for statewide races
- SF Elections for local SF races
- Scrape county registrars for other Bay Area

**Tier 3 - Enrichment**
- Vote Smart for voting records and interest group ratings
- FEC for campaign finance (federal races)
- L2 for voter targeting and demographics

### Recommendation

For comprehensive race/candidate data, **Ballotpedia** or **BallotReady** are worth the investment:
- Manual data collection is expensive in eng time
- They have researchers updating daily
- Local race coverage (school boards, etc.) is nearly impossible to scrape
- $5-10k/year vs. weeks of engineering time

Start with a 3-week BallotReady trial to evaluate data quality and coverage for Bay Area races.

### Idempotent Fetch Pattern

```ruby
class ElectionFetchService
  include GracefulShutdown

  def kill_file_name = "elections"

  def initialize(date: nil, verbose: false)
    @date = date
    @verbose = verbose
    @data_dir = Rails.root.join("tmp/election_data")
  end

  def fetch_all
    FileUtils.mkdir_p(@data_dir)

    [
      -> { fetch_ca_sos },
      -> { fetch_sf_elections },
      -> { fetch_ballotpedia }
    ].each do |fetcher|
      break if should_stop?
      fetcher.call
    end
  end

  private

  def fetch_ca_sos
    cache_path = @data_dir.join("ca_sos_#{@date || 'latest'}.json")

    # Skip if recently fetched
    return if cache_path.exist? && cache_path.mtime > 1.day.ago

    puts "Fetching CA SOS data..." if @verbose
    data = CaSecretaryOfStateScraper.new.fetch_races(@date)

    File.write(cache_path, data.to_json)
  end

  # ... similar for other sources
end
```

---

## Implementation Plan

### Phase 1: Data Source Integration

**Goal:** Get BallotReady and Vote Smart data flowing into the system.

**1.1 Services (No migrations needed)**
```bash
app/services/ballot_ready_service.rb    # GraphQL client for BallotReady API
app/services/vote_smart_service.rb      # REST client for Vote Smart API
```

**1.2 Rake Tasks**
```bash
rake elections:fetch_ballot_ready       # Fetch races, candidates, measures
rake elections:fetch_vote_smart         # Fetch ratings, voting records
rake elections:sync                     # Sync to DB via ElectionImportService
```

**Deliverable:** Can run `rake elections:fetch_ballot_ready` and get Bay Area race data into tmp/election_data/

---

### Phase 2: Schema Enhancements

**Migration 1: Add gl_affinity to people**
```ruby
# db/migrate/YYYYMMDD_add_gl_affinity_to_people.rb
class AddGlAffinityToPeople < ActiveRecord::Migration[8.0]
  def change
    add_column :people, :gl_affinity, :integer, default: 0
    add_column :people, :vote_smart_id, :string  # For API lookups
    add_index :people, :vote_smart_id, unique: true
    add_index :people, :gl_affinity
  end
end
```

**Migration 2: Make channels polymorphic**
```ruby
# db/migrate/YYYYMMDD_add_channelable_to_channels.rb
class AddChannelableToChannels < ActiveRecord::Migration[8.0]
  def change
    add_column :channels, :channelable_type, :string
    add_column :channels, :channelable_id, :bigint
    add_index :channels, [:channelable_type, :channelable_id], unique: true
  end
end
```

**Migration 3: User subscriptions**
```ruby
# db/migrate/YYYYMMDD_create_user_subscriptions.rb
class CreateUserSubscriptions < ActiveRecord::Migration[8.0]
  def change
    create_table :user_subscriptions do |t|
      t.references :user, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.string :status, default: "active"     # active, muted, unsubscribed
      t.string :source, default: "explicit"   # explicit, votable, cascaded
      t.datetime :last_engaged_at
      t.integer :engagement_count, default: 0
      t.timestamps
    end

    add_index :user_subscriptions, [:user_id, :channel_id], unique: true
    add_index :user_subscriptions, [:user_id, :status]
  end
end
```

**Migration 4: User districts (normalized from jsonb)**
```ruby
# db/migrate/YYYYMMDD_create_user_districts.rb
class CreateUserDistricts < ActiveRecord::Migration[8.0]
  def change
    create_table :user_districts do |t|
      t.references :user, null: false, foreign_key: true
      t.references :district, null: false, foreign_key: true
      t.timestamps
    end

    add_index :user_districts, [:user_id, :district_id], unique: true
  end
end
```

**Migration 5: Interest signals**
```ruby
# db/migrate/YYYYMMDD_create_interest_signals.rb
class CreateInterestSignals < ActiveRecord::Migration[8.0]
  def change
    create_table :interest_signals do |t|
      t.references :user, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.string :response, null: false          # interested, not_interested
      t.string :source                         # email, push, browse
      t.string :campaign_id
      t.timestamps
    end

    add_index :interest_signals, [:user_id, :channel_id, :created_at]
  end
end
```

---

### Phase 3: Model Updates

**3.1 Person model**
```ruby
# app/models/person.rb
class Person < ApplicationRecord
  has_one :channel, as: :channelable, dependent: :destroy

  validates :gl_affinity, numericality: { in: -100..100 }, allow_nil: true

  scope :allies, -> { where("gl_affinity > 25") }
  scope :opponents, -> { where("gl_affinity < -25") }

  after_create :create_channel_if_notable

  private

  def create_channel_if_notable
    return if gl_affinity.nil? || gl_affinity == 0
    create_channel!(
      channel_type: "politician",
      name: slug,
      display_name: name
    )
  end
end
```

**3.2 Race model**
```ruby
# app/models/race.rb
class Race < ApplicationRecord
  has_one :channel, as: :channelable, dependent: :destroy

  after_create :create_channel!

  def create_channel!
    channel || create_channel(
      channel_type: "race",
      name: "#{election.date.year}_#{office.title.parameterize}_#{district&.code || 'at_large'}".squeeze("_"),
      display_name: to_s
    )
  end
end
```

**3.3 Channel model**
```ruby
# app/models/channel.rb
class Channel < ApplicationRecord
  belongs_to :channelable, polymorphic: true, optional: true

  has_many :user_subscriptions, dependent: :destroy
  has_many :subscribers, through: :user_subscriptions, source: :user
end
```

**3.4 User model**
```ruby
# app/models/user.rb
class User < ApplicationRecord
  has_many :user_subscriptions, dependent: :destroy
  has_many :subscribed_channels, through: :user_subscriptions, source: :channel

  has_many :user_districts, dependent: :destroy
  has_many :districts_normalized, through: :user_districts, source: :district

  def votable_races
    Race.joins(:district).where(district: districts_normalized)
  end

  def sync_votable_subscriptions!
    votable_races.includes(:channel).find_each do |race|
      user_subscriptions.find_or_create_by!(channel: race.channel) do |sub|
        sub.source = "votable"
        sub.status = "active"
      end
    end
  end
end
```

---

### Phase 4: Data Import Pipeline

**4.1 BallotReadyService**
```ruby
# app/services/ballot_ready_service.rb
class BallotReadyService
  BASE_URL = "https://api.ballotready.org/graphql"

  def initialize
    @api_key = Rails.application.credentials.ballot_ready_api_key
  end

  def fetch_races(state: "CA", election_date: nil)
    # GraphQL query for races
  end

  def fetch_candidates(race_id:)
    # GraphQL query for candidates
  end

  def fetch_ballot_measures(state: "CA", election_date: nil)
    # GraphQL query for measures
  end
end
```

**4.2 VoteSmartService**
```ruby
# app/services/vote_smart_service.rb
class VoteSmartService
  BASE_URL = "https://api.votesmart.org"

  def initialize
    @api_key = Rails.application.credentials.vote_smart_api_key
  end

  def get_candidate_bio(candidate_id)
    get("CandidateBio.getBio", candidateId: candidate_id)
  end

  def get_candidate_ratings(candidate_id)
    get("Rating.getCandidateRating", candidateId: candidate_id)
  end

  def get_voting_record(candidate_id, year: nil)
    get("Votes.getBillsByOfficialYearOffice", candidateId: candidate_id, year: year)
  end

  def search_candidates(state:, office_id: nil, election_year: nil)
    get("Candidates.getByOfficeState", stateId: state, officeId: office_id, electionYear: election_year)
  end

  private

  def get(method, params = {})
    response = HTTP.get("#{BASE_URL}/#{method}", params: params.merge(key: @api_key, o: "JSON"))
    JSON.parse(response.body)
  end
end
```

**4.3 Affinity Calculator**
```ruby
# app/services/affinity_calculator.rb
class AffinityCalculator
  # Interest groups weighted by GL alignment
  SIG_WEIGHTS = {
    # Pro-housing / YIMBY
    "California YIMBY" => 1.0,
    "SPUR" => 0.8,

    # Business / fiscal responsibility
    "SF Chamber of Commerce" => 0.7,
    "CA Chamber of Commerce" => 0.6,
    "National Federation of Independent Business" => 0.5,

    # Public safety
    "California Police Chiefs Association" => 0.4,

    # Environmental (mixed)
    "Sierra Club" => 0.2,
    "League of Conservation Voters" => 0.2,

    # Opposed
    "Democratic Socialists of America" => -1.0,
    "SEIU" => -0.3,
    "California Teachers Association" => -0.2,
  }.freeze

  def calculate(person)
    ratings = VoteSmartService.new.get_candidate_ratings(person.vote_smart_id)
    return nil if ratings.empty?

    weighted_sum = 0.0
    weight_total = 0.0

    ratings.each do |rating|
      weight = SIG_WEIGHTS[rating["sigName"]]
      next unless weight

      # Rating is 0-100, convert to -100 to +100 contribution
      score = rating["rating"].to_f
      contribution = (score - 50) * 2 * weight
      weighted_sum += contribution
      weight_total += weight.abs
    end

    return nil if weight_total.zero?

    (weighted_sum / weight_total).round.clamp(-100, 100)
  end
end
```

---

### Phase 5: Rake Tasks

```ruby
# lib/tasks/elections.rake
namespace :elections do
  desc "Fetch data from BallotReady"
  task :fetch_ballot_ready, [:state] => :environment do |t, args|
    state = args[:state] || "CA"
    service = BallotReadyService.new

    puts "Fetching races for #{state}..."
    data = service.fetch_races(state: state)
    File.write(Rails.root.join("tmp/election_data/ballot_ready_#{state}.json"), data.to_json)
    puts "Saved #{data['races'].count} races"
  end

  desc "Fetch data from Vote Smart"
  task :fetch_vote_smart, [:state] => :environment do |t, args|
    state = args[:state] || "CA"
    service = VoteSmartService.new

    puts "Fetching officials for #{state}..."
    officials = service.search_candidates(state: state)

    officials.each do |official|
      ratings = service.get_candidate_ratings(official["candidateId"])
      official["ratings"] = ratings
    end

    File.write(Rails.root.join("tmp/election_data/vote_smart_#{state}.json"), officials.to_json)
    puts "Saved #{officials.count} officials with ratings"
  end

  desc "Sync fetched data to database"
  task sync: :environment do
    # Load BallotReady data
    ballot_ready = JSON.parse(File.read(Rails.root.join("tmp/election_data/ballot_ready_CA.json")))
    vote_smart = JSON.parse(File.read(Rails.root.join("tmp/election_data/vote_smart_CA.json")))

    # Import via ElectionImportService
    ballot_ready["races"].each do |race_data|
      # Map BallotReady format to ElectionImportService
    end

    # Calculate affinities
    Person.find_each do |person|
      next unless person.vote_smart_id
      affinity = AffinityCalculator.new.calculate(person)
      person.update!(gl_affinity: affinity) if affinity
    end
  end

  desc "Create channels for races and notable people"
  task channels: :environment do
    Race.includes(:election, :office, :district).where.missing(:channel).find_each(&:create_channel!)
    Person.where("gl_affinity IS NOT NULL AND gl_affinity != 0").where.missing(:channel).find_each(&:create_channel_if_notable)
  end

  desc "Full pipeline"
  task cron: [:fetch_ballot_ready, :fetch_vote_smart, :sync, :channels]
end
```

---

### Phase 6: UI & Address Collection

**6.1 Address Lookup Service**
```ruby
# app/services/address_lookup_service.rb
class AddressLookupService
  def initialize(query)
    @query = query.strip
  end

  def lookup
    return zip_lookup if zip_only?
    google_places_lookup
  end

  def assign_districts_to_user(user, lat:, lng:)
    districts = District.contains_point(lat, lng)
    user.user_districts.destroy_all
    districts.each { |d| user.user_districts.create!(district: d) }
    user.sync_votable_subscriptions!
    districts
  end

  private

  def zip_only?
    @query.match?(/^\d{5}(-\d{4})?$/)
  end

  def zip_lookup
    # Use ZIP centroid
  end

  def google_places_lookup
    # Call Google Places API
  end
end
```

**6.2 Elections Controller**
```ruby
# app/controllers/elections_controller.rb
class ElectionsController < ApplicationController
  def index
    @needs_address = current_user&.user_districts&.empty?

    if @needs_address
      @featured_races = Race.featured.includes(:channel, :candidacies)
    else
      @races_by_level = {
        local: current_user.votable_races.local.upcoming,
        state: current_user.votable_races.state.upcoming,
        federal: current_user.votable_races.federal.upcoming
      }
    end

    @upcoming_election = Election.upcoming.first
  end

  def set_address
    result = AddressLookupService.new(params[:address]).lookup
    if result
      districts = AddressLookupService.new(params[:address])
        .assign_districts_to_user(current_user, lat: result[:lat], lng: result[:lng])
      redirect_to elections_path, notice: "Found #{districts.count} districts"
    else
      redirect_to elections_path, alert: "Could not find that address"
    end
  end
end
```

---

### Execution Order

| Week | Phase | Deliverables |
|------|-------|--------------|
| 1 | BallotReady Integration | Service, fetch task, sample data |
| 1 | Vote Smart Integration | Service, fetch task, ratings data |
| 2 | Migrations | All 5 migrations, model updates |
| 2 | Affinity Calculator | Auto-populate gl_affinity from ratings |
| 3 | Channel Creation | Polymorphic channels for races/people |
| 3 | Rake Pipeline | `elections:cron` full pipeline |
| 4 | Address Collection | Google Places, user districts |
| 4 | Elections UI | /elections with personalized races |

---

### API Keys Needed

```yaml
# config/credentials.yml.enc
ballot_ready_api_key: "..."   # From BallotReady ($5k contract)
vote_smart_api_key: "..."     # Free registration
google_places_api_key: "..."  # Already have?
```

---

### Existing Code to Leverage

| Component | Status | Notes |
|-----------|--------|-------|
| `ElectionImportService` | ✅ Exists | Use for syncing BallotReady → DB |
| `Person` model | ✅ Exists | Add `gl_affinity`, `vote_smart_id` |
| `Race` model | ✅ Exists | Add polymorphic channel |
| `Channel` model | ✅ Exists | Add `channelable_type/id` |
| `District` model | ✅ Exists | Has `contains_point` scope |
| `users.districts` | ✅ Exists (jsonb) | Normalize to `user_districts` table |
| `users.latitude/longitude` | ✅ Exists | Use for district lookup |

---

## Related Documentation

| Doc | Purpose |
|-----|---------|
| `docs/meta/AFFINITY_SCORES.md` | Detailed affinity score examples (TODO) |
| `docs/BATCH_PROCESSING.md` | Rake task patterns and batch processing |
| `MAINTENANCE.md` | Cron setup, troubleshooting |

---

## Affinity-Aware Content Processing

**Key Insight:** Affinity scores must propagate to content for AI agents and post generation to know whether content should be amplified vs. debunked.

### Affinity Propagation Chain

```
Person (-95) → XAccount → XPost → ContentSource → ContentBundle
                 ↓
Organization (-80) → ContentSource (inherited)
```

**How content gets affinity:**

```ruby
class ContentSource < ApplicationRecord
  # Affinity flows from the source's author
  def computed_affinity
    return affinity_score if affinity_score.present?

    # From X account → person/org
    if x_account_id.present?
      x_account.affinity_score
    # From organization
    elsif organization_id.present?
      organization.gl_affinity_score
    # From person (for quotes, campaign materials)
    elsif person_id.present?
      person.gl_affinity
    else
      0  # Unknown/neutral
    end
  end
end

class ContentBundle < ApplicationRecord
  # Bundle affinity = affinity of root content
  def computed_affinity
    root_content_source&.computed_affinity || 0
  end

  # Classification for AI tools
  def affinity_classification
    case computed_affinity
    when 50..100 then :strong_ally
    when 25..49 then :ally
    when -24..24 then :neutral
    when -49..-25 then :opponent
    when -100..-50 then :strong_opponent
    end
  end

  # For AI prompts
  def credibility_label
    case affinity_classification
    when :strong_ally, :ally
      "TRUSTED SOURCE - aligned with GL values"
    when :neutral
      "NEUTRAL SOURCE - verify claims independently"
    when :opponent
      "OPPOSED SOURCE - may contain misleading framing, verify carefully"
    when :strong_opponent
      "HOSTILE SOURCE - likely contains claims requiring rebuttal"
    end
  end
end
```

### AI Agent Tool Integration

When AI agents search for or retrieve content, affinity context must be included:

```ruby
class SearchKnowledgeTool < ChatTools::BaseTool
  def format_result(content_source)
    affinity = content_source.computed_affinity

    # Always include affinity context for non-neutral sources
    affinity_note = case affinity
    when -100..-50
      "⚠️ HOSTILE SOURCE (#{affinity}): Treat claims skeptically, good for debunking"
    when -49..-25
      "⚡ OPPOSED SOURCE (#{affinity}): May have biased framing"
    when 50..100
      "✓ TRUSTED SOURCE (#{affinity}): Aligned with GL values"
    else
      nil
    end

    <<~RESULT
      #{content_source.title}
      #{affinity_note}

      #{content_source.summary}
    RESULT
  end
end
```

### Post Generation Framing

`PostGenerationService` must know when to amplify vs. rebut:

```ruby
class PostGenerationService
  def system_prompt_for_bundle(bundle)
    base_prompt = SYSTEM_PROMPT

    case bundle.affinity_classification
    when :strong_ally, :ally
      base_prompt + <<~ADDITION

        SOURCE CONTEXT: This content is from an aligned source (affinity: #{bundle.computed_affinity}).
        - Present their arguments favorably
        - Quote directly to amplify their voice
        - Provide supporting evidence for their claims
      ADDITION

    when :opponent, :strong_opponent
      base_prompt + <<~ADDITION

        SOURCE CONTEXT: This content is from an opposing source (affinity: #{bundle.computed_affinity}).
        - This is material to REBUT or DUNK ON
        - Point out flawed logic, missing context, or misleading claims
        - Provide counter-evidence and correct the record
        - Use the source's own words against them when effective
        - Maintain a confident, fact-based tone (not shrill)
      ADDITION

    else # neutral
      base_prompt
    end
  end
end
```

### XPost Classification Enhancement

When classifying XPosts, include affinity context:

```ruby
class XPost < ApplicationRecord
  # Quick check for dunking opportunities
  def opponent_content?
    x_account&.affinity_score.to_i < -25
  end

  def ally_content?
    x_account&.affinity_score.to_i > 25
  end

  # For batch classification
  scope :from_opponents, -> {
    joins(:x_account)
      .joins("LEFT JOIN organizations ON x_accounts.organization_id = organizations.id")
      .where("organizations.gl_affinity_score < -25 OR x_accounts.is_garry = false")
  }
end
```

### Content Label Requirements

All opponent content (-50 or lower) in the system should be labeled:

| Affinity | Label | Usage |
|----------|-------|-------|
| -100 to -50 | `hostile` | Quote-tweeted to debunk, generate counter-posts |
| -49 to -25 | `opposed` | Treat with skepticism, verify claims |
| -24 to 24 | (none) | Standard neutral processing |
| 25 to 49 | (none) | Generally trustworthy, amplify |
| 50 to 100 | `trusted` | Primary sources for GL positions |

### Example: Jackie Fielder Tweet Processing

```ruby
# Jackie Fielder: gl_affinity = -95
# Her X account inherits this from Person or Organization

fielder_tweet = XPost.find_by(x_account: fielder_account)
fielder_tweet.x_account.affinity_score  # => -95

# When ingested to ContentSource
source = ContentSource.create_from_x_post!(fielder_tweet)
source.computed_affinity  # => -95 (from x_account)

# Bundle creation
bundle = ContentBundle.create!(root_content_source: source)
bundle.credibility_label
# => "HOSTILE SOURCE - likely contains claims requiring rebuttal"

# Post generation prompt includes:
# "This content is from an opposing source (affinity: -95).
#  This is material to REBUT or DUNK ON..."
```

### RAG Search with Affinity Filtering

Users may want to find opponent content to respond to:

```ruby
class SearchKnowledgeTool
  # "Find claims from opponents about rent control"
  def execute(query:, affinity_filter: nil)
    results = base_search(query)

    case affinity_filter
    when "opponents", "hostile"
      results = results.where("computed_affinity < -25")
    when "allies", "trusted"
      results = results.where("computed_affinity > 25")
    end

    results.map { |r| format_result_with_affinity(r) }
  end
end
```

---

## Comprehensive API Analysis: Sync Frequency Recommendations

### Vote Smart API - Complete Endpoint Analysis

| Endpoint Class | Key Methods | Data Type | Sync Frequency | GL Use Case |
|----------------|-------------|-----------|----------------|-------------|
| **CandidateBio** | `getBio`, `getDetailedBio` | Candidate profiles | **One-time + on-demand** | Populate Person bios, education, profession |
| **Candidates** | `getByOfficeState`, `getByElection` | Candidate lookups | **Monthly during election season** | Find new candidates as they file |
| **Officials** | `getStatewide`, `getByOfficeState` | Current officeholders | **Quarterly** | Track who currently holds office |
| **Rating** | `getCandidateRating`, `getSigList` | Interest group scorecards | **Quarterly** | Auto-populate gl_affinity (KEY VALUE) |
| **Votes** | `getBill`, `getBillsByOfficialYearOffice` | Voting records | **Weekly during session** | Track incumbent voting patterns |
| **NPAT** | `getNpat` | Political Courage Test | **One-time per candidate** | Self-reported policy positions |
| **Committee** | `getCommitteeMembers` | Committee assignments | **Quarterly** | Know what committees people serve on |
| **Election** | `getElectionByYearState` | Election definitions | **Monthly** | Know upcoming elections |
| **Measure** | `getMeasuresByYearState` | Ballot measures | **Monthly during election season** | Get measure summaries |
| **Local** | `getCounties`, `getCities` | Local jurisdictions | **One-time** | Build jurisdiction hierarchy |
| **District** | `getByOfficeState` | District definitions | **One-time + after redistricting** | Map offices to districts |
| **Office** | `getTypes`, `getOfficesByType` | Office definitions | **One-time** | Build office hierarchy |
| **State** | `getStateIDs`, `getState` | State metadata | **One-time** | Reference data |
| **Address** | `getOffice`, `getCampaign` | Contact info | **Monthly** | Candidate contact info |
| **Leadership** | `getPositions` | Leadership positions | **Quarterly** | Track party/committee leadership |

### BallotReady/CivicEngine API - Complete Endpoint Analysis

| Endpoint | Data Type | Sync Frequency | GL Use Case |
|----------|-----------|----------------|-------------|
| `/elections` | Election definitions | **Monthly** | Know upcoming elections with dates |
| `/positions` | Offices/seats | **One-time + redistricting** | Build office hierarchy |
| `/candidates` | Candidate data | **Weekly during election season** | Core candidate data, bios, positions |
| `/measures` | Ballot measures | **Weekly during election season** | Propositions with pro/con arguments |
| `/endorsements` | Endorsement data | **Weekly** | Who endorses whom |
| `/incumbents` | Current holders | **Quarterly** | Track current officeholders |

### Recommended Sync Strategy

```ruby
# lib/tasks/elections.rake

namespace :elections do
  # === ONE-TIME SYNCS (run once, update after redistricting) ===

  desc "One-time: Sync jurisdictions, offices, districts"
  task setup: :environment do
    VoteSmartService.sync_states           # State reference data
    VoteSmartService.sync_offices          # Office types/levels
    VoteSmartService.sync_districts("CA")  # District definitions
    BallotReadyService.sync_positions      # All positions
  end

  # === DAILY SYNC (election season: 90 days before election) ===

  desc "Daily: Sync hot election data"
  task daily: :environment do
    # Only run during election season
    return unless Election.upcoming.where("date < ?", 90.days.from_now).exists?

    BallotReadyService.sync_candidates(updated_since: 1.day.ago)
    BallotReadyService.sync_measures(updated_since: 1.day.ago)
  end

  # === WEEKLY SYNC ===

  desc "Weekly: Sync candidate data and voting records"
  task weekly: :environment do
    VoteSmartService.sync_candidates("CA", election_year: Date.current.year)
    VoteSmartService.sync_voting_records(since: 1.week.ago)
    BallotReadyService.sync_endorsements
  end

  # === MONTHLY SYNC ===

  desc "Monthly: Full candidate refresh"
  task monthly: :environment do
    VoteSmartService.sync_candidates("CA")
    VoteSmartService.sync_elections("CA")
    BallotReadyService.sync_elections
  end

  # === QUARTERLY SYNC ===

  desc "Quarterly: Full data refresh including ratings"
  task quarterly: :environment do
    VoteSmartService.sync_officials("CA")    # Current officeholders
    VoteSmartService.sync_ratings("CA")      # Interest group ratings → affinity
    VoteSmartService.sync_committees("CA")   # Committee assignments
  end

  # === ON-DEMAND SYNC ===

  desc "On-demand: Refresh specific candidate"
  task :refresh_candidate, [:person_id] => :environment do |t, args|
    person = Person.find(args[:person_id])

    # Get latest from Vote Smart
    VoteSmartService.refresh_bio(person)
    VoteSmartService.refresh_ratings(person)
    VoteSmartService.refresh_votes(person)

    # Recalculate affinity
    AffinityCalculator.new.calculate_and_save(person)
  end

  desc "On-demand: Refresh specific race"
  task :refresh_race, [:race_id] => :environment do |t, args|
    race = Race.find(args[:race_id])
    BallotReadyService.refresh_race(race)
    race.candidacies.each { |c| VoteSmartService.refresh_bio(c.person) }
  end
end
```

### Cron Schedule

```bash
# /etc/cron.d/garryslist-elections

# Daily during election season (check runs internally)
0 6 * * * cd /app && bin/rails elections:daily >> log/elections_daily.log 2>&1

# Weekly on Sundays
0 3 * * 0 cd /app && bin/rails elections:weekly >> log/elections_weekly.log 2>&1

# Monthly on 1st
0 2 1 * * cd /app && bin/rails elections:monthly >> log/elections_monthly.log 2>&1

# Quarterly (Jan, Apr, Jul, Oct)
0 1 1 1,4,7,10 * cd /app && bin/rails elections:quarterly >> log/elections_quarterly.log 2>&1
```

### Data Freshness Requirements

| Data Type | Staleness Tolerance | Notes |
|-----------|---------------------|-------|
| **Election dates** | 1 month | Rarely change |
| **Candidate list** | 1 week | New filings during election season |
| **Candidate bios** | 1 month | Rarely change |
| **Voting records** | 1 week | Update weekly during session |
| **Interest group ratings** | 3 months | Published periodically |
| **Endorsements** | 1 week | Can change during campaign |
| **Poll results** | N/A | Not synced, use for posts only |

---

## Open Questions

1. **Channel creation threshold:** Create channels for ALL races, or only those with content/endorsement?
   - Recommendation: Create for races with endorsement OR in user-votable districts

2. **Affinity persistence:** Should user affinity be cached or computed on demand?
   - Recommendation: Cache, recompute on profile changes

3. **Historical depth:** 2020? Earlier?
   - Recommendation: 2020 for now, valuable for "track record" features

4. **Non-CA races:** Track national races Garry tweets about?
   - Recommendation: Yes, but lower priority than CA races