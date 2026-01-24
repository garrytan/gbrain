# Garry's List Personalized Feed v2 - Implementation Plan

## Background & Problem Statement

Garry's List is a 501(c)(4) civic engagement platform centered around Garry Tan's political voice. The core value proposition is helping Bay Area residents understand local politics through Garry's curated perspective.

### What We Built (v0.7.1)

We implemented an LLM-powered personalized feed using Claude Haiku. The `FeedGeneratorAgent` makes tool calls to fetch Garry's tweets, search content, and get user profiles, then generates personalized "explainer" paragraphs for each feed item that reference the user's specific memories and issue positions.

### Why It Failed

- **Latency**: Feed loads need to return in <200ms. Haiku API calls take 500-2000ms minimum, even with caching.
- **Cost**: LLM generation per-user doesn't scale. At 10K users with 1-hour cache TTL, we'd be making thousands of Haiku calls per day.
- **Complexity**: Cache invalidation on profile changes, cold start latency, unpredictable generation quality.

### The New Approach

Replace LLM-generated feeds with a **channel subscription model**:

1. Garry's tweets are classified into **issue channels** (housing, business_taxes, public_safety, etc.)
2. Users are subscribed to all channels by default (full firehose of Garry's voice)
3. As we learn about users through chat, we **adjust channel weights** (boost what they care about, mute what they don't)
4. Feed generation becomes a simple weighted query - no LLM in the hot path
5. New issue channels **emerge organically** from Garry's tweets via weekly clustering
6. **Async personalization**: After feed loads, one LLM call generates annotations for high-relevance items (appears in 1-3 seconds)

---

## 1. X Archive Ingest

### Context

Garry has downloaded his full X (Twitter) archive. This contains years of tweets - political commentary, YC content, personal stuff, everything. We need to parse this into the database as the foundation for the ontology.

### Implementation

- Parse the Twitter archive JSON format (tweets.js, typically)
- Create ContentSource records for each tweet with:
  - `source_type: "tweet"`
  - `author_username: "garrytan"`
  - `external_id`: tweet ID
  - `content`: tweet text
  - `published_at`: tweet timestamp
  - `metadata`: engagement metrics, media, etc.
- Preserve thread relationships using `conversation_id` and `in_reply_to_tweet_id`
- Preserve quote tweet relationships using `parent_content_source_id`
- Filter during or after ingest to identify **political tweets only** (non-political YC/tech/personal tweets should be excluded or flagged)

### Output

- All Garry's tweets in ContentSource table
- Thread/quote relationships intact
- Ready for ontology extraction

---

## 2. Ontology Bootstrap

### Context

We need to establish the initial set of **issue channels** - the categories of political topics Garry talks about. This isn't a generic taxonomy; it's specifically derived from what Garry actually tweets about. Examples might include: housing/YIMBY, business taxes, public safety, schools, homelessness, downtown revitalization, state politics, etc.

### Implementation

**Step 1: Extract candidate issues**

- Take all political tweets from the archive
- Run an LLM pass to extract issue tags from each tweet (can be batched)
- Prompt: "What political issue(s) does this tweet discuss? Return as tags: housing, taxes, public_safety, etc."

**Step 2: Cluster and deduplicate**

- Aggregate all extracted tags across tweets
- Count frequency of each tag
- Use LLM to merge synonyms/related tags:
  - "CEO tax", "business taxes", "Prop M" → `business_taxes`
  - "housing", "YIMBY", "building permits" → `housing`
  - "crime", "police", "public safety", "DA" → `public_safety`

**Step 3: Create canonical channels**

- Aim for 15-25 channels (not too granular, not too broad)
- Each channel gets:
  - `name`: machine-readable slug (e.g., `business_taxes`)
  - `display_name`: human-readable (e.g., "Business Taxes & Prop M")
  - `description`: 1-2 sentence explanation
  - `keywords`: array of related terms for matching
  - `embedding`: vector embedding of description + keywords for similarity matching

### Output

- `IssueChannel` records in database
- Ready for tweet classification

---

## 3. Classification System

### Context

Every tweet needs to be classified into one or more issue channels with a confidence score. This enables feed filtering by channel and powers the subscription system.

### Models

```ruby
class IssueChannel < ApplicationRecord
  # name: string (slug)
  # display_name: string
  # description: text
  # keywords: jsonb (array of strings)
  # embedding: vector (for similarity matching)
  # is_active: boolean (can archive channels)
  # tweet_count: integer (counter cache)

  has_many :content_classifications
  has_many :content_sources, through: :content_classifications
  has_many :user_channel_subscriptions
end

class ContentClassification < ApplicationRecord
  # content_source_id: bigint
  # issue_channel_id: bigint
  # confidence: float (0.0 - 1.0)
  # classified_at: datetime
  # classification_method: string (e.g., "llm", "embedding_similarity", "keyword_match")

  belongs_to :content_source
  belongs_to :issue_channel
end
```

### Implementation

**Classification service:**

- For each tweet, compute similarity against all channel embeddings
- If similarity > 0.7, create ContentClassification with that confidence
- A tweet can belong to multiple channels (e.g., a tweet about housing taxes hits both `housing` and `business_taxes`)
- Tweets with NO classification above 0.6 threshold are flagged as **orphans** for ontology evolution

**On ingest of new tweets:**

- Run classification automatically
- If orphan, add to `needs_review` queue

### Output

- All tweets classified into channels
- Orphan tweets tracked for ontology evolution
- Ready for user subscriptions

---

## 4. User Subscription Model

### Context

Users should see a personalized feed based on their interests. Instead of generating this with an LLM, we use a **subscription weight** model:

- Weight 1.0 = normal (default for all channels)
- Weight 2.0 = boosted (user really cares about this)
- Weight 0.5 = reduced
- Weight 0.0 = muted (user doesn't want to see this)

New users start subscribed to everything at weight 1.0 - they get the full Garry firehose. As we learn about them, we adjust weights.

### Model

```ruby
class UserChannelSubscription < ApplicationRecord
  # user_id: bigint
  # issue_channel_id: bigint
  # weight: float (default 1.0)
  # source: string (how weight was set: "default", "chat_inferred", "explicit")
  # updated_at: datetime

  belongs_to :user
  belongs_to :issue_channel
end
```

### Implementation

**On user creation:**

- Create UserChannelSubscription for EVERY active IssueChannel with weight 1.0
- Source: "default"

**Subscription management:**

```ruby
UserChannelSubscription.boost!(user, channel)   # → set weight 2.0
UserChannelSubscription.reduce!(user, channel)  # → set weight 0.5
UserChannelSubscription.mute!(user, channel)    # → set weight 0.0
UserChannelSubscription.reset!(user, channel)   # → set weight 1.0
```

### Output

- Every user has subscription weights for all channels
- Ready for chat integration and feed generation

---

## 5. Chat Integration

### Context

The chat agent already captures user preferences via `SaveMemoryTool` and `UpdateProfileTool`. We need to connect these signals to channel subscription weights. When a user says "I care about housing" or "I don't want to hear about state politics", the chat should adjust their subscriptions.

All subscription management happens through chat - no explicit "manage subscriptions" UI.

### Implementation

**New chat tool: `AdjustChannelSubscriptionTool`**

- Triggered when user expresses interest/disinterest in a topic
- Maps user statement to issue channel(s)
- Adjusts weight accordingly

**Signal mapping:**

| User says | Action |
|-----------|--------|
| "I care about housing" | Boost `housing` to 2.0 |
| "I'm really concerned about crime" | Boost `public_safety` to 2.0 |
| "I don't care about state politics" | Mute `state_politics` to 0.0 |
| "Stop showing me tax stuff" | Mute `business_taxes` to 0.0 |
| "I'm a teacher" | Boost `education` to 2.0 |
| "I live in the Mission" | Boost `sf_local` + relevant district channels |

**Integration with existing tools:**

- `UpdateProfileTool` already captures issue_positions - these should also trigger subscription adjustments
- `SetAddressTool` could boost location-relevant channels

**System prompt addition:**

```
When the user expresses strong interest or disinterest in a political topic,
use the adjust_channel_subscription tool to update their feed preferences.

Examples:
- "I really care about X" → boost X channel
- "I don't want to hear about Y" → mute Y channel
- "Z is my top issue" → boost Z channel
```

### Thumbs Down Feedback Loop

Users can thumbs-down a feed item, which opens a mini-chat:

```
[Feed Item: CEO tax tweet]
                          👎 ← user clicks

"What didn't you like about this post?"
> "I don't care about business tax stuff"

→ Chat processes this
→ Mutes `business_taxes` channel
→ "Got it, I'll show you less about business taxes."
```

This keeps all preference management conversational and captures *why* they don't like something. Feedback is also stored for ontology review.

### Output

- Chat naturally adjusts feed subscriptions
- Thumbs down creates feedback loop via chat
- Preferences derived from stated issues and interests

---

## 6. Fan-Out Feed Generation

### Context

This is the critical fix. Feed generation must be <200ms with no LLM in the hot path. We use pre-computed channel weights to score and rank tweets.

### Scoring Algorithm

```ruby
def compute_score(tweet)
  classifications = tweet.content_classifications
  return 1.0 if classifications.empty? # Unclassified tweets show at default weight

  weights = classifications.map do |c|
    @subscriptions[c.issue_channel_id]&.weight || 1.0
  end

  # Mute is absolute - if ANY channel is muted, hide the tweet entirely
  return 0.0 if weights.any?(&:zero?)

  # Otherwise boost wins - show prominently if any channel is boosted
  weights.max
end
```

**Rationale:** If someone muted `business_taxes`, they don't want to see CEO tax stuff even if it's also tangentially about housing. Muting should be respected strongly. But if any channel is boosted, the tweet surfaces prominently.

### Feed Service

```ruby
class FeedService
  def initialize(user)
    @user = user
    @subscriptions = user.user_channel_subscriptions
                         .includes(:issue_channel)
                         .index_by(&:issue_channel_id)
  end

  def generate(limit: 20, offset: 0)
    # Get Garry's recent tweets (last 30 days)
    tweets = ContentSource.garry_tweets
                          .where("published_at > ?", 30.days.ago)
                          .includes(:content_classifications)

    # Score each tweet based on user's subscription weights
    scored_tweets = tweets.map do |tweet|
      score = compute_score(tweet)
      { tweet: tweet, score: score }
    end

    # Filter out muted (score 0) and sort by score × recency
    scored_tweets
      .reject { |t| t[:score] == 0 }
      .sort_by { |t| -t[:score] * recency_factor(t[:tweet].published_at) }
      .slice(offset, limit)
      .map { |t| t[:tweet] }
  end

  private

  def compute_score(tweet)
    classifications = tweet.content_classifications
    return 1.0 if classifications.empty?

    weights = classifications.map do |c|
      @subscriptions[c.issue_channel_id]&.weight || 1.0
    end

    return 0.0 if weights.any?(&:zero?)
    weights.max
  end

  def recency_factor(published_at)
    # Tweets from today = 1.0, decay over time
    days_old = (Time.current - published_at) / 1.day
    Math.exp(-0.05 * days_old) # Exponential decay
  end
end
```

### Performance

- Single DB query for tweets + classifications (eager loaded)
- Single DB query for user subscriptions (cached on service init)
- Pure Ruby scoring - no external calls
- Expected response: <50ms

---

## 7. Async Personalization Annotations

### Context

While the feed loads instantly (<200ms), we want to add personalized context for high-relevance items. This happens async after the initial load - annotations appear in 1-3 seconds in a right column next to relevant items.

### UI Layout

```
┌─────────────────────────────────────┬──────────────────────────────┐
│ [Tweet about CEO tax]               │ "You mentioned being upset   │
│ @garrytan · 2h                      │  about Prop M - this is the  │
│ The CEO tax compromise is falling   │  latest on that fight."      │
│ apart...                            │                              │
├─────────────────────────────────────┼──────────────────────────────┤
│ [Tweet about housing]               │                              │
│ @garrytan · 5h                      │  (no annotation - not        │
│ Great news on permit reform...      │   particularly personal)     │
├─────────────────────────────────────┼──────────────────────────────┤
│ [Tweet about District 7]            │ "This is about your          │
│ @garrytan · 8h                      │  supervisor district."       │
│ D7 supervisor race heating up...    │                              │
└─────────────────────────────────────┴──────────────────────────────┘
```

Key points:
- Only SOME items get annotations (where personalization adds value)
- Annotations appear after feed loads (not blocking)
- One LLM call per feed load (not per item)

### Implementation

**Controller triggers async job after rendering feed:**

```ruby
class FeedsController < ApplicationController
  def show
    @feed_items = FeedService.new(current_user).generate(limit: 20)

    # Kick off async personalization after response sent
    FeedPersonalizationJob.perform_later(current_user.id, @feed_items.pluck(:id))
  end
end
```

**Personalization job:**

```ruby
class FeedPersonalizationJob < ApplicationJob
  queue_as :default

  def perform(user_id, feed_item_ids)
    user = User.find(user_id)
    items = ContentSource.where(id: feed_item_ids)

    prompt = build_prompt(user, items)

    response = Anthropic::Client.new.messages.create(
      model: "claude-3-5-haiku-20241022",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }]
    )

    annotations = parse_annotations(response)

    # Broadcast via Turbo Stream to the user's feed
    Turbo::StreamsChannel.broadcast_update_to(
      "feed_#{user_id}",
      target: "feed-annotations",
      partial: "feeds/annotations",
      locals: { annotations: annotations }
    )
  end

  private

  def build_prompt(user, items)
    <<~PROMPT
      Here are the feed items being shown to this user:
      #{format_items(items)}

      Here's what we know about the user:
      - Address: #{user.full_address}
      - Districts: #{user.districts_summary}
      - Memories: #{user.memories.recent.pluck(:content).join("; ")}
      - Issue positions: #{user.political_profile&.issue_positions}

      For items where personalization would add value (user has expressed
      related interest, item affects their district, etc.), provide a
      1-2 sentence annotation explaining why this matters TO THEM.

      Return JSON only:
      {
        "annotations": [
          { "item_id": 123, "text": "You mentioned X - this is related." },
          { "item_id": 456, "text": "This affects your district directly." }
        ]
      }

      IMPORTANT: Only include items where personalization genuinely adds context.
      Most items should NOT have annotations. Be selective.
    PROMPT
  end
end
```

### Result

- Feed loads instantly (<200ms)
- Personalization streams in 1-3 seconds later via Turbo Streams
- Only relevant items get annotations
- One LLM call per feed load (amortized cost)

---

## 8. Ontology Evolution

### Context

Garry tweets about new issues over time. The CEO tax didn't exist as an issue until recently. We need the ontology to grow organically based on what Garry is actually talking about, without manual intervention for every new topic.

### Detection Mechanism

**Weekly job: `OntologyEvolutionJob`**

1. **Gather orphans**: Find Garry's tweets from last 30 days with no classification above 0.6 confidence

2. **Cluster orphans**: Use embedding similarity to cluster orphan tweets
   - Algorithm: HDBSCAN or simple agglomerative clustering
   - Minimum cluster size: 5 tweets (don't create channels for one-off topics)

3. **Propose new channels**: For each cluster of 5+ tweets:
   - Use LLM to analyze the cluster and propose a channel name + description
   - Create `ProposedChannel` record with sample tweets

4. **Admin review**: Surface proposed channels in admin UI for approval/dismissal

### Models

```ruby
class ProposedChannel < ApplicationRecord
  # suggested_name: string
  # suggested_display_name: string
  # suggested_description: text
  # sample_tweet_ids: jsonb (array of ContentSource IDs)
  # status: string (pending, approved, dismissed)
  # reviewed_at: datetime
  # reviewed_by_id: bigint (admin user)
  # created_issue_channel_id: bigint (if approved)
end
```

### Implementation

```ruby
class OntologyEvolutionJob < ApplicationJob
  queue_as :low

  ORPHAN_THRESHOLD = 0.6
  MIN_CLUSTER_SIZE = 5
  LOOKBACK_DAYS = 30

  def perform
    orphans = ContentSource.garry_tweets
                           .where("published_at > ?", LOOKBACK_DAYS.days.ago)
                           .left_joins(:content_classifications)
                           .group("content_sources.id")
                           .having(
                             "MAX(content_classifications.confidence) < ? OR " \
                             "MAX(content_classifications.confidence) IS NULL",
                             ORPHAN_THRESHOLD
                           )

    return if orphans.count < MIN_CLUSTER_SIZE

    clusters = EmbeddingClusterer.cluster(orphans, min_size: MIN_CLUSTER_SIZE)

    clusters.each do |cluster|
      next if cluster.size < MIN_CLUSTER_SIZE

      suggestion = ChannelSuggestionService.suggest(cluster)

      ProposedChannel.create!(
        suggested_name: suggestion[:name],
        suggested_display_name: suggestion[:display_name],
        suggested_description: suggestion[:description],
        sample_tweet_ids: cluster.pluck(:id).first(10),
        status: :pending
      )
    end
  end
end
```

### On Approval

When admin approves a proposed channel:

1. Create new `IssueChannel` from the proposal
2. Reclassify the sample tweets (and similar tweets) into the new channel
3. Create `UserChannelSubscription` at weight 1.0 for all existing users
4. Mark proposal as approved

### Output

- Ontology grows with Garry's voice
- New issues detected automatically from his tweets
- Human approval prevents ontology explosion

---

## 9. Admin UI

### Issue Channels Management (`/admin/issue_channels`)

**List view:**
- All channels with tweet count, active status
- Quick toggle for active/inactive

**Show view:**
- Channel details (name, description, keywords)
- Sample tweets in this channel
- Classification stats (average confidence, count over time)
- Edit/archive actions

**Merge tool:**
- Select two channels to merge
- Reassigns all classifications to target channel
- Archives source channel

### Proposed Channels Review (`/admin/proposed_channels`)

**List view:**
- Pending proposals with suggested name, tweet count
- Quick approve/dismiss actions

**Show view:**
- Full suggested details
- All sample tweets displayed
- Option to edit name/description before approving
- Approve / Dismiss buttons

### User Subscriptions View (in user admin)

**On user show page:**
- Table of all channel subscriptions with current weights
- Admin can manually adjust weights if needed
- History of weight changes with source (chat_inferred, explicit, etc.)

---

## Migration Plan

### Phase 1: Foundation (do first)

1. X archive ingest into ContentSource
2. IssueChannel model + migrations
3. ContentClassification model + migrations
4. Bootstrap initial ontology from archive (LLM extraction)
5. Classify all Garry tweets into channels

### Phase 2: User Integration

6. UserChannelSubscription model + migrations
7. Create default subscriptions for existing users (after_create hook for new users)
8. New FeedService with weighted scoring
9. Update FeedsController to use new FeedService

### Phase 3: Chat Integration

10. AdjustChannelSubscriptionTool for chat
11. System prompt updates for subscription signals
12. Wire UpdateProfileTool to also adjust subscriptions
13. Thumbs down UI + mini-chat feedback flow

### Phase 4: Async Personalization

14. FeedPersonalizationJob
15. Turbo Stream annotations partial
16. Feed view updates for annotation column

### Phase 5: Evolution

17. ProposedChannel model + migrations
18. OntologyEvolutionJob (weekly)
19. EmbeddingClusterer service
20. ChannelSuggestionService (LLM naming)
21. Admin UI for proposed channels

### Phase 6: Cleanup

22. Remove/deprecate FeedGeneratorAgent
23. Remove Haiku feed generation code
24. Remove old feed caching (UserFeedService, DefaultFeedService)
25. Update tests

---

## Success Metrics

| Metric | Current (v0.7.1) | Target (v2) |
|--------|------------------|-------------|
| Feed latency (p99) | 1-3 seconds | <200ms |
| Cost per feed load | ~$0.01-0.02 | $0 (async: ~$0.002) |
| Ontology coverage | N/A | <5% orphaned tweets |
| Personalization latency | N/A | 1-3 seconds (non-blocking) |

---

## Open Questions (Resolved)

1. **Should users be able to explicitly manage subscriptions?**

   → No. Chat-only adjustment. Thumbs down feedback opens mini-chat.

2. **How to handle tweets that span multiple high-weight channels?**

   → Max weight wins, UNLESS any channel is muted (then hide entirely).

3. **Should we show users why something is in their feed?**

   → Yes, via async personalization annotations in right column.

4. **Retroactive subscription adjustment?**

   → Derived from known issues via chat. No explicit UI for now.

---

## Files to Create/Modify

### New Files

```
app/models/issue_channel.rb
app/models/content_classification.rb
app/models/user_channel_subscription.rb
app/models/proposed_channel.rb

app/services/feed_service.rb
app/services/tweet_classifier_service.rb
app/services/ontology_bootstrap_service.rb
app/services/embedding_clusterer.rb
app/services/channel_suggestion_service.rb

app/services/chat_tools/adjust_channel_subscription_tool.rb

app/jobs/feed_personalization_job.rb
app/jobs/ontology_evolution_job.rb
app/jobs/classify_tweet_job.rb

app/controllers/admin/issue_channels_controller.rb
app/controllers/admin/proposed_channels_controller.rb

app/views/admin/issue_channels/*
app/views/admin/proposed_channels/*
app/views/feeds/_annotations.html.erb

db/migrate/XXXXXX_create_issue_channels.rb
db/migrate/XXXXXX_create_content_classifications.rb
db/migrate/XXXXXX_create_user_channel_subscriptions.rb
db/migrate/XXXXXX_create_proposed_channels.rb
```

### Modified Files

```
app/controllers/feeds_controller.rb (use new FeedService, trigger async job)
app/views/pages/feed.html.erb (add annotation column)
app/services/chat_responder_service.rb (add new tool)
config/system_prompts/garry_agent.txt (subscription adjustment instructions)
config/routes.rb (admin routes)
app/views/layouts/admin.html.erb (sidebar links)
```

### Deprecated Files (Phase 6)

```
app/services/feed_generator_agent.rb
app/services/user_feed_service.rb
app/services/default_feed_service.rb
app/services/feed_tools/*.rb
```
