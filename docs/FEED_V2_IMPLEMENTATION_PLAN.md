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

1. Garry's tweets are classified into **issue channels** derived from his ontology
2. Users are subscribed to all channels by default (full firehose of Garry's voice)
3. **User's memories and political profile drive subscriptions** - when we learn something new about them, an LLM evaluates their full context and recalculates channel weights
4. Feed generation becomes a simple weighted query - no LLM in the hot path
5. New issue channels **emerge organically** from Garry's tweets via weekly clustering
6. **Async personalization**: After feed loads, one LLM call generates annotations for high-relevance items (appears in 1-3 seconds)

---

## Existing User Context Models

The system already captures rich user context through two models:

### UserMemory

Stores discrete memories about users learned through chat:

```ruby
class UserMemory < ApplicationRecord
  MEMORY_TYPES = %w[insight preference fact correction]
  CATEGORIES = %w[issue politician group personal behavior]

  # Fields: content, memory_type, category, confidence (0-100)
  # Has embeddings for similarity search
  # Tracks reinforcement and superseding
end
```

**Examples:**
- `[issue/preference]` "Strongly opposes the CEO tax, calls it anti-business"
- `[politician/insight]` "Admires Matt Mahan's approach to homelessness"
- `[personal/fact]` "Works in tech, lives in the Mission"
- `[group/preference]` "Supports GrowSF but skeptical of YIMBY Action"

### UserPoliticalProfile

Structured political profile with typed fields:

```ruby
class UserPoliticalProfile < ApplicationRecord
  # political_origin_story: text - What got them into politics
  # garrys_list_motivation: text - Why they're here
  # political_goals: text - Vote smart vs get involved
  # issue_positions: jsonb - [{issue, stance, reasoning, confidence}]
  # admired_politicians: jsonb - [{name, reasons, confidence}]
  # disliked_politicians: jsonb - [{name, reasons, confidence}]
  # completeness_score: integer (0-100)
end
```

**These models are the source of truth for personalization.** Channel subscriptions should be derived from them, not managed separately.

---

## 1. Ontology Bootstrap

### Context

We need to establish the initial set of **issue channels** - the categories of political topics Garry talks about. This is derived from Garry's X archive (being ingested separately). Examples: housing/YIMBY, business taxes, public safety, schools, homelessness, downtown revitalization, state politics, etc.

### Implementation

**Step 1: Extract candidate issues from Garry's political tweets**

- Run an LLM pass to extract issue tags from each tweet (batched)
- Prompt: "What political issue(s) does this tweet discuss? Return as tags."

**Step 2: Cluster and deduplicate**

- Aggregate all extracted tags, count frequency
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
  - `embedding`: vector embedding for similarity matching

### Model

```ruby
class IssueChannel < ApplicationRecord
  # name: string (slug, unique)
  # display_name: string
  # description: text
  # keywords: jsonb (array of strings)
  # embedding: vector (1536 dimensions)
  # is_active: boolean (default true)
  # tweet_count: integer (counter cache)

  has_many :content_classifications
  has_many :content_sources, through: :content_classifications
  has_many :user_channel_subscriptions
end
```

### Output

- 15-25 `IssueChannel` records representing Garry's political ontology
- Ready for tweet classification

---

## 2. Content Classification

### Context

Every Garry tweet needs to be classified into one or more issue channels with a confidence score. This enables feed filtering and powers the subscription system.

### Model

```ruby
class ContentClassification < ApplicationRecord
  # content_source_id: bigint
  # issue_channel_id: bigint
  # confidence: float (0.0 - 1.0)
  # classified_at: datetime
  # classification_method: string ("llm", "embedding_similarity", "keyword_match")

  belongs_to :content_source
  belongs_to :issue_channel

  scope :high_confidence, -> { where("confidence >= 0.7") }
  scope :orphaned, -> { where("confidence < 0.6") }
end
```

### Classification Service

```ruby
class TweetClassifierService
  CONFIDENCE_THRESHOLD = 0.7
  ORPHAN_THRESHOLD = 0.6

  def classify(content_source)
    # Generate embedding for tweet content
    tweet_embedding = EmbeddingService.embed(content_source.content)

    # Compare against all active channel embeddings
    IssueChannel.active.find_each do |channel|
      similarity = cosine_similarity(tweet_embedding, channel.embedding)

      if similarity >= CONFIDENCE_THRESHOLD
        ContentClassification.create!(
          content_source: content_source,
          issue_channel: channel,
          confidence: similarity,
          classification_method: "embedding_similarity"
        )
      end
    end

    # Flag as orphan if no classifications above threshold
    if content_source.content_classifications.empty?
      content_source.update!(needs_ontology_review: true)
    end
  end
end
```

### On Ingest

- Run classification automatically for new Garry tweets
- Tweets with no classification above 0.6 are flagged as orphans for ontology evolution

---

## 3. User Channel Subscriptions (Memory & Profile Driven)

### Context

This is the critical integration point. User channel subscriptions are **derived from their memories and political profile**, not managed as a separate data structure.

When anything changes about what we know about a user:
- New memory saved
- Memory reinforced or superseded
- Political profile updated (issue position, politician, etc.)

...we trigger an **LLM evaluation** that recalculates their channel weights based on their full context.

### Model

```ruby
class UserChannelSubscription < ApplicationRecord
  # user_id: bigint
  # issue_channel_id: bigint
  # weight: float (default 1.0)
  #   - 0.0 = muted (never show)
  #   - 0.5 = reduced
  #   - 1.0 = normal (default)
  #   - 2.0 = boosted (show prominently)
  # derived_from: string ("default", "llm_evaluation", "explicit_feedback")
  # reasoning: text (LLM's explanation for this weight)
  # evaluated_at: datetime

  belongs_to :user
  belongs_to :issue_channel

  scope :boosted, -> { where("weight > 1.0") }
  scope :muted, -> { where("weight = 0.0") }
  scope :active, -> { where("weight > 0.0") }
end
```

### Subscription Evaluation Service

This is the core logic that translates user context into channel weights:

```ruby
class SubscriptionEvaluationService
  def initialize(user)
    @user = user
    @profile = user.political_profile
    @memories = user.memories.active.high_confidence
  end

  def evaluate!
    # Build context for LLM
    context = build_user_context
    channels = IssueChannel.active.pluck(:id, :name, :display_name, :description)

    # Ask LLM to evaluate channel relevance
    response = evaluate_with_llm(context, channels)

    # Update subscriptions based on LLM response
    apply_weights(response[:channel_weights])

    # Log the evaluation
    @user.update!(subscriptions_evaluated_at: Time.current)
  end

  private

  def build_user_context
    {
      # From UserPoliticalProfile
      origin_story: @profile&.political_origin_story,
      motivation: @profile&.garrys_list_motivation,
      goals: @profile&.political_goals,
      issue_positions: @profile&.issue_positions || [],
      admired_politicians: @profile&.admired_politicians || [],
      disliked_politicians: @profile&.disliked_politicians || [],

      # From UserMemory
      memories: @memories.map do |m|
        {
          content: m.content,
          category: m.category,
          type: m.memory_type,
          confidence: m.confidence
        }
      end,

      # Location context
      address: @user.full_address,
      districts: @user.districts
    }
  end

  def evaluate_with_llm(context, channels)
    prompt = build_evaluation_prompt(context, channels)

    response = Anthropic::Client.new.messages.create(
      model: "claude-3-5-haiku-20241022",
      max_tokens: 2048,
      messages: [{ role: "user", content: prompt }]
    )

    parse_evaluation_response(response)
  end

  def build_evaluation_prompt(context, channels)
    <<~PROMPT
      You are evaluating a user's interest in political issue channels for a personalized feed.

      ## User Context

      **Political Origin Story:**
      #{context[:origin_story] || "Unknown"}

      **Why They Joined:**
      #{context[:motivation] || "Unknown"}

      **Goals:**
      #{context[:goals] || "Unknown"}

      **Issue Positions:**
      #{format_issue_positions(context[:issue_positions])}

      **Politicians They Admire:**
      #{format_politicians(context[:admired_politicians])}

      **Politicians They Dislike:**
      #{format_politicians(context[:disliked_politicians])}

      **Memories/Insights:**
      #{format_memories(context[:memories])}

      **Location:**
      #{context[:address] || "Unknown"}
      Districts: #{context[:districts]&.join(", ") || "Unknown"}

      ## Available Channels

      #{format_channels(channels)}

      ## Task

      Based on this user's context, assign a weight to each channel:
      - 2.0 = BOOST: User has expressed strong interest, this is core to their political identity
      - 1.0 = NORMAL: Default, no strong signal either way
      - 0.5 = REDUCE: User seems less interested, but don't hide entirely
      - 0.0 = MUTE: User has explicitly expressed disinterest or this conflicts with their values

      Consider:
      - Their stated issue positions (strongest signal)
      - Politicians they follow/admire often indicate issue interests
      - Their origin story and goals reveal underlying motivations
      - Memories categorized as "issue" are direct signals
      - Location affects relevance of local vs state issues

      Return JSON only:
      {
        "channel_weights": [
          {"channel_id": 1, "weight": 2.0, "reasoning": "User explicitly mentioned caring about housing"},
          {"channel_id": 2, "weight": 1.0, "reasoning": "No strong signal"},
          {"channel_id": 3, "weight": 0.0, "reasoning": "User said they don't care about state politics"}
        ]
      }
    PROMPT
  end

  def apply_weights(channel_weights)
    channel_weights.each do |cw|
      subscription = UserChannelSubscription.find_or_initialize_by(
        user: @user,
        issue_channel_id: cw["channel_id"]
      )

      subscription.update!(
        weight: cw["weight"],
        reasoning: cw["reasoning"],
        derived_from: "llm_evaluation",
        evaluated_at: Time.current
      )
    end
  end
end
```

### Triggering Evaluation

Evaluation happens when user context changes. Add callbacks to the source models:

```ruby
# In UserMemory
class UserMemory < ApplicationRecord
  after_commit :trigger_subscription_evaluation, on: [:create, :update]

  private

  def trigger_subscription_evaluation
    return if superseded? # Don't re-evaluate for old memories

    EvaluateUserSubscriptionsJob.perform_later(user_id)
  end
end

# In UserPoliticalProfile
class UserPoliticalProfile < ApplicationRecord
  after_commit :trigger_subscription_evaluation, on: [:create, :update]

  private

  def trigger_subscription_evaluation
    EvaluateUserSubscriptionsJob.perform_later(user_id)
  end
end
```

### Debouncing

Multiple rapid changes shouldn't trigger multiple evaluations:

```ruby
class EvaluateUserSubscriptionsJob < ApplicationJob
  queue_as :default

  # Debounce: only run if no evaluation in last 5 minutes
  def perform(user_id)
    user = User.find(user_id)

    # Skip if recently evaluated
    if user.subscriptions_evaluated_at && user.subscriptions_evaluated_at > 5.minutes.ago
      Rails.logger.info("[SubscriptionEval] Skipping user #{user_id}, recently evaluated")
      return
    end

    SubscriptionEvaluationService.new(user).evaluate!
  end
end
```

### Default Subscriptions for New Users

Users without any context get all channels at weight 1.0:

```ruby
# In User model
after_create :create_default_subscriptions

private

def create_default_subscriptions
  IssueChannel.active.find_each do |channel|
    user_channel_subscriptions.create!(
      issue_channel: channel,
      weight: 1.0,
      derived_from: "default",
      reasoning: "Default subscription for new user"
    )
  end
end
```

---

## 4. Feed Generation (No LLM in Hot Path)

### Context

Feed generation must be <200ms with no LLM calls. We use the pre-computed channel weights to score and rank tweets.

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

**Rationale:** If someone muted `business_taxes`, they don't want to see CEO tax tweets even if also tagged `housing`. Muting is respected absolutely. But if any channel is boosted, the tweet surfaces prominently.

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
    tweets = ContentSource.garry_tweets
                          .where("published_at > ?", 30.days.ago)
                          .includes(:content_classifications)

    scored_tweets = tweets.map do |tweet|
      score = compute_score(tweet)
      { tweet: tweet, score: score }
    end

    scored_tweets
      .reject { |t| t[:score] == 0 }
      .sort_by { |t| -t[:score] * recency_factor(t[:tweet].published_at) }
      .slice(offset, limit)
      .map { |t| t[:tweet] }
  end

  private

  def compute_score(tweet)
    # ... as above
  end

  def recency_factor(published_at)
    days_old = (Time.current - published_at) / 1.day
    Math.exp(-0.05 * days_old)
  end
end
```

### Performance

- Single DB query for tweets + classifications (eager loaded)
- Single DB query for user subscriptions (cached)
- Pure Ruby scoring - no external calls
- Expected response: <50ms

---

## 5. Async Personalization Annotations

### Context

While the feed loads instantly (<200ms), we enhance it with personalized annotations that appear 1-3 seconds later. These reference the user's specific memories and profile to explain why items matter to them.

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
│ [Tweet about District 7]            │ "This is your supervisor     │
│ @garrytan · 8h                      │  district - you said you     │
│ D7 supervisor race heating up...    │  wanted to get more involved"│
└─────────────────────────────────────┴──────────────────────────────┘
```

- Only SOME items get annotations (where user context adds value)
- One LLM call per feed load (not per item)
- Delivered via Turbo Streams after initial render

### Implementation

```ruby
class FeedPersonalizationJob < ApplicationJob
  queue_as :default

  def perform(user_id, feed_item_ids)
    user = User.find(user_id)
    items = ContentSource.where(id: feed_item_ids)
    profile = user.political_profile
    memories = user.memories.active.recent.limit(20)

    prompt = build_prompt(user, profile, memories, items)

    response = Anthropic::Client.new.messages.create(
      model: "claude-3-5-haiku-20241022",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }]
    )

    annotations = parse_annotations(response)

    Turbo::StreamsChannel.broadcast_update_to(
      "feed_#{user_id}",
      target: "feed-annotations",
      partial: "feeds/annotations",
      locals: { annotations: annotations }
    )
  end

  private

  def build_prompt(user, profile, memories, items)
    <<~PROMPT
      Generate personalized annotations for feed items based on user context.

      ## User Context

      **Issue Positions:**
      #{profile&.issue_positions&.map { |p| "- #{p['issue']}: #{p['stance']}" }&.join("\n") || "None recorded"}

      **Politicians They Care About:**
      Admired: #{profile&.admired_politicians&.map { |p| p['name'] }&.join(", ") || "None"}
      Disliked: #{profile&.disliked_politicians&.map { |p| p['name'] }&.join(", ") || "None"}

      **Recent Memories:**
      #{memories.map { |m| "- [#{m.category}] #{m.content}" }.join("\n")}

      **Location:**
      #{user.full_address}

      ## Feed Items

      #{items.map.with_index { |item, i| "#{i + 1}. [ID: #{item.id}] #{item.content}" }.join("\n\n")}

      ## Task

      For items where the user's context creates a meaningful personal connection, write a 1-2 sentence annotation.

      DO NOT annotate items where:
      - There's no clear connection to their stated interests
      - The connection would be generic ("relevant to your interest in politics")

      DO annotate items where:
      - It directly relates to an issue position they hold
      - It mentions a politician they've expressed opinions about
      - It affects their specific district/location
      - It connects to a specific memory we have about them

      Return JSON only:
      {
        "annotations": [
          {"item_id": 123, "text": "You've been tracking the CEO tax fight - here's the latest."},
          {"item_id": 456, "text": "This is about Matt Mahan, who you mentioned admiring."}
        ]
      }

      Most items should NOT have annotations. Be selective.
    PROMPT
  end
end
```

---

## 6. Thumbs Down Feedback Loop

### Context

Users can give explicit feedback on feed items via thumbs down. This opens a mini-chat to understand why, which then flows back into their memories and triggers subscription re-evaluation.

### Flow

```
[Feed Item: CEO tax tweet]
                          👎 ← user clicks

Modal opens:
"What didn't you like about this post?"

User types: "I don't care about business tax stuff"

→ ChatResponderService processes this as a message
→ SaveMemoryTool saves: [issue/preference] "Not interested in business tax content"
→ after_commit triggers EvaluateUserSubscriptionsJob
→ SubscriptionEvaluationService runs
→ business_taxes channel weight → 0.0 (muted)
→ "Got it, I'll show you less about business taxes."
```

### Implementation

```ruby
# In FeedsController
def thumbs_down
  @feed_item = ContentSource.find(params[:id])
  @conversation = current_user.chat_conversations.create!(
    title: "Feed feedback",
    metadata: { feedback_for_content_source_id: @feed_item.id }
  )

  # Render modal with chat interface
  respond_to do |format|
    format.turbo_stream
  end
end
```

The chat handles the rest naturally - it saves memories, updates profile, and subscriptions get re-evaluated automatically via the callbacks.

---

## 7. Ontology Evolution

### Context

Garry tweets about new issues over time. We detect emerging topics by clustering "orphan" tweets (those that don't classify well into existing channels).

### Weekly Job

```ruby
class OntologyEvolutionJob < ApplicationJob
  queue_as :low

  ORPHAN_THRESHOLD = 0.6
  MIN_CLUSTER_SIZE = 5
  LOOKBACK_DAYS = 30

  def perform
    # Find Garry's recent tweets that didn't classify well
    orphans = ContentSource.garry_tweets
                           .where("published_at > ?", LOOKBACK_DAYS.days.ago)
                           .where(needs_ontology_review: true)

    return if orphans.count < MIN_CLUSTER_SIZE

    # Cluster by embedding similarity
    clusters = EmbeddingClusterer.cluster(orphans, min_size: MIN_CLUSTER_SIZE)

    clusters.each do |cluster|
      next if cluster.size < MIN_CLUSTER_SIZE

      # Ask LLM to name the cluster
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

### Proposed Channel Model

```ruby
class ProposedChannel < ApplicationRecord
  # suggested_name: string
  # suggested_display_name: string
  # suggested_description: text
  # sample_tweet_ids: jsonb
  # status: string (pending, approved, dismissed)
  # reviewed_at: datetime
  # reviewed_by_id: bigint
  # created_issue_channel_id: bigint

  enum status: { pending: "pending", approved: "approved", dismissed: "dismissed" }

  def approve!(admin_user)
    channel = IssueChannel.create!(
      name: suggested_name,
      display_name: suggested_display_name,
      description: suggested_description
    )

    # Reclassify the sample tweets
    ContentSource.where(id: sample_tweet_ids).find_each do |tweet|
      TweetClassifierService.new.classify(tweet)
    end

    # Create default subscriptions for all users
    User.find_each do |user|
      user.user_channel_subscriptions.create!(
        issue_channel: channel,
        weight: 1.0,
        derived_from: "default"
      )
    end

    update!(
      status: :approved,
      reviewed_at: Time.current,
      reviewed_by_id: admin_user.id,
      created_issue_channel_id: channel.id
    )
  end
end
```

---

## 8. Admin UI

### Issue Channels (`/admin/issue_channels`)

- List all channels with tweet counts, active status
- Edit channel name, description, keywords
- Merge channels (reassign classifications)
- Archive/activate channels

### Proposed Channels (`/admin/proposed_channels`)

- List pending proposals with sample tweets
- Approve (creates channel, reclassifies tweets, creates subscriptions)
- Dismiss (marks as rejected)
- Edit suggestion before approving

### User Subscriptions (in `/admin/users/:id`)

- Table showing all channel subscriptions with weights
- Show reasoning from LLM evaluation
- Show when last evaluated
- Manual override capability (sets `derived_from: "admin_override"`)

---

## Migration Plan

### Phase 1: Ontology & Classification

1. Create `IssueChannel` model and migration
2. Create `ContentClassification` model and migration
3. Bootstrap initial ontology from Garry's tweets (LLM extraction)
4. Classify all existing Garry tweets

### Phase 2: Subscription System

5. Create `UserChannelSubscription` model and migration
6. Add `subscriptions_evaluated_at` to User
7. Implement `SubscriptionEvaluationService`
8. Add callbacks to `UserMemory` and `UserPoliticalProfile`
9. Create `EvaluateUserSubscriptionsJob`
10. Create default subscriptions for existing users

### Phase 3: Feed Generation

11. Implement new `FeedService` with weighted scoring
12. Update `FeedsController` to use new service
13. Add async personalization job and Turbo Stream views

### Phase 4: Feedback & Evolution

14. Implement thumbs down feedback flow
15. Create `ProposedChannel` model
16. Implement `OntologyEvolutionJob`
17. Admin UI for channels and proposals

### Phase 5: Cleanup

18. Remove `FeedGeneratorAgent`
19. Remove old feed caching services
20. Update tests

---

## Key Integration Points

### Memory → Subscriptions

```
User says something in chat
  → SaveMemoryTool creates UserMemory
    → after_commit callback
      → EvaluateUserSubscriptionsJob.perform_later
        → SubscriptionEvaluationService reads all memories + profile
          → LLM evaluates channel weights
            → UserChannelSubscription records updated
```

### Profile → Subscriptions

```
User shares political view in chat
  → UpdateProfileTool updates UserPoliticalProfile
    → after_commit callback
      → EvaluateUserSubscriptionsJob.perform_later
        → (same flow as above)
```

### Feed Load

```
User loads /feed
  → FeedService.new(user).generate
    → Query tweets + classifications (eager loaded)
    → Query user subscriptions (single query)
    → Score each tweet by channel weights
    → Return sorted, filtered list
  → Render feed (<200ms)
  → FeedPersonalizationJob.perform_later
    → LLM generates annotations using memories + profile
    → Turbo Stream updates (1-3s later)
```

---

## Success Metrics

| Metric | Current (v0.7.1) | Target (v2) |
|--------|------------------|-------------|
| Feed latency (p99) | 1-3 seconds | <200ms |
| Cost per feed load | ~$0.01-0.02 | $0 (async: ~$0.002) |
| Subscription eval cost | N/A | ~$0.005 per profile change |
| Ontology coverage | N/A | <5% orphaned tweets |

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
app/services/subscription_evaluation_service.rb
app/services/embedding_clusterer.rb
app/services/channel_suggestion_service.rb

app/jobs/evaluate_user_subscriptions_job.rb
app/jobs/feed_personalization_job.rb
app/jobs/ontology_evolution_job.rb
app/jobs/classify_tweet_job.rb

app/controllers/admin/issue_channels_controller.rb
app/controllers/admin/proposed_channels_controller.rb

app/views/admin/issue_channels/*
app/views/admin/proposed_channels/*
app/views/feeds/_annotations.html.erb
app/views/feeds/_thumbs_down_modal.html.erb

db/migrate/XXXXXX_create_issue_channels.rb
db/migrate/XXXXXX_create_content_classifications.rb
db/migrate/XXXXXX_create_user_channel_subscriptions.rb
db/migrate/XXXXXX_create_proposed_channels.rb
db/migrate/XXXXXX_add_subscriptions_evaluated_at_to_users.rb
db/migrate/XXXXXX_add_needs_ontology_review_to_content_sources.rb
```

### Modified Files

```
app/models/user.rb (add association, callback for default subscriptions)
app/models/user_memory.rb (add callback to trigger subscription evaluation)
app/models/user_political_profile.rb (add callback to trigger subscription evaluation)
app/controllers/feeds_controller.rb (use new FeedService, add thumbs_down action)
app/views/pages/feed.html.erb (add annotation column, thumbs down UI)
config/routes.rb (admin routes, thumbs_down route)
app/views/layouts/admin.html.erb (sidebar links)
```

### Deprecated Files (Phase 5)

```
app/services/feed_generator_agent.rb
app/services/user_feed_service.rb
app/services/default_feed_service.rb
app/services/feed_tools/*.rb
```
