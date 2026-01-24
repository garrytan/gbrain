# Garry's List Personalized Feed v2 - Implementation Plan

## Background & Problem Statement

Garry's List is a 501(c)(4) civic engagement platform centered around Garry Tan's political voice. The core value proposition is helping Bay Area residents understand local politics through Garry's curated perspective.

### What We Built (v0.7.1)

We implemented an LLM-powered personalized feed using Claude Haiku. The `FeedGeneratorAgent` makes tool calls to fetch Garry's tweets, search content, and get user profiles, then generates personalized "explainer" paragraphs for each feed item.

### Why It Failed

- **Latency**: Feed loads need to return in <200ms. Haiku API calls take 500-2000ms minimum.
- **Cost**: LLM generation per-user doesn't scale.
- **Complexity**: Cache invalidation, cold start latency, unpredictable quality.

### The New Approach

1. **ContentBundle → Post pipeline**: When @garrytan posts political content, we create a ContentBundle and auto-generate a Post (TLDR + CTA + explainer) using Opus 4.5
2. **Admin approval flow**: Generated Posts are drafts that admin reviews/edits/approves
3. **Channel-based subscriptions**: Posts inherit issue channel classifications; users subscribe to channels
4. **Simple filtered feeds**: No denormalization - just filtered queries based on user's channel subscriptions
5. **Async personalization**: After feed loads, one LLM call adds relevant annotations

---

## Architecture Overview

```
@garrytan political tweet
        ↓
ContentBundle created (thread, quotes, linked articles)
        ↓
Opus 4.5 generates Post (draft)
  - TLDR (1-2 sentences)
  - Call to Action (if applicable)
  - Explainer (full breakdown)
        ↓
Admin reviews in /admin/posts
  - Edit content
  - Adjust classifications
  - Approve → status: published
        ↓
Post appears in feeds
  - Default feed: all published posts, reverse chrono
  - User feed: filtered by channel subscriptions
        ↓
Async personalization (1-3s)
  - LLM generates annotations using user's memories/profile
  - "Your supervisor voted against this" / "You mentioned caring about this"
```

---

## Existing Models (Reference)

### ContentBundle

Groups related content for AI consumption:

```ruby
class ContentBundle < ApplicationRecord
  # bundle_type: single, thread, quote_thread
  # formatted_context: Pre-rendered markdown for AI

  belongs_to :root_content_source, class_name: "ContentSource"
  has_many :content_bundle_items
  has_many :content_sources, through: :content_bundle_items
end
```

### UserMemory

Discrete memories learned through chat:

```ruby
class UserMemory < ApplicationRecord
  MEMORY_TYPES = %w[insight preference fact correction]
  CATEGORIES = %w[issue politician group personal behavior]

  # content, memory_type, category, confidence (0-100)
end
```

### UserPoliticalProfile

Structured political profile:

```ruby
class UserPoliticalProfile < ApplicationRecord
  # political_origin_story, garrys_list_motivation, political_goals
  # issue_positions: jsonb [{issue, stance, reasoning, confidence}]
  # admired_politicians: jsonb [{name, reasons, confidence}]
  # disliked_politicians: jsonb [{name, reasons, confidence}]
end
```

---

## 1. Post Model Enhancement

### Context

The existing `Post` model handles blog content. We enhance it to:
- Link to a source `ContentBundle`
- Store structured content (TLDR, CTA, explainer) as JSON
- Have its own channel classifications (inherited from ContentBundle, then editable)

### Migration

```ruby
class EnhancePostsForFeed < ActiveRecord::Migration[7.1]
  def change
    add_reference :posts, :content_bundle, foreign_key: true, null: true

    add_column :posts, :structured_content, :jsonb, default: {}, null: false
    # Structure:
    # {
    #   "tldr": "One-two sentence summary",
    #   "call_to_action": {
    #     "type": "email|attend|sign|call|share",
    #     "text": "Email your supervisor",
    #     "url": "mailto:...",
    #     "deadline": "2024-02-01"
    #   },
    #   "explainer": "Full markdown breakdown..."
    # }

    add_column :posts, :generation_status, :string, default: "manual", null: false
    # Values: manual (old posts), generating, generated, edited, failed

    add_column :posts, :generated_at, :datetime
    add_column :posts, :approved_at, :datetime
    add_column :posts, :approved_by_id, :bigint

    add_index :posts, :content_bundle_id
    add_index :posts, :generation_status
    add_index :posts, [:status, :published_at]  # For feed queries
  end
end
```

### Model Updates

```ruby
class Post < ApplicationRecord
  belongs_to :content_bundle, optional: true  # Optional for legacy posts
  belongs_to :approved_by, class_name: "User", optional: true

  has_many :post_classifications, dependent: :destroy
  has_many :issue_channels, through: :post_classifications

  enum :generation_status, {
    manual: "manual",           # Legacy posts, manually created
    generating: "generating",   # Opus currently generating
    generated: "generated",     # Generated, awaiting review
    edited: "edited",           # Admin has edited the generated content
    failed: "failed"            # Generation failed
  }, prefix: true

  scope :pending_review, -> { where(generation_status: [:generated, :edited], status: :draft) }
  scope :feed_published, -> { published.order(published_at: :desc) }

  # Structured content accessors
  def tldr
    structured_content["tldr"]
  end

  def call_to_action
    structured_content["call_to_action"]
  end

  def explainer
    structured_content["explainer"]
  end

  def has_call_to_action?
    call_to_action.present? && call_to_action["text"].present?
  end

  # Copy classifications from ContentBundle on first save
  after_create :inherit_classifications, if: :content_bundle

  private

  def inherit_classifications
    content_bundle.content_classifications.find_each do |cc|
      post_classifications.create!(
        issue_channel: cc.issue_channel,
        confidence: cc.confidence,
        inherited: true
      )
    end
  end
end
```

### PostClassification Model

```ruby
class PostClassification < ApplicationRecord
  # post_id: bigint
  # issue_channel_id: bigint
  # confidence: float (0.0 - 1.0)
  # inherited: boolean (true if copied from ContentBundle)

  belongs_to :post
  belongs_to :issue_channel

  scope :high_confidence, -> { where("confidence >= 0.7") }
end
```

---

## 2. IssueChannel Model

### Context

Issue channels represent the political topics in Garry's ontology. They're bootstrapped from his tweet archive and evolve over time.

### Model

```ruby
class IssueChannel < ApplicationRecord
  # name: string (slug, unique) - e.g., "business_taxes"
  # display_name: string - e.g., "Business Taxes & Prop M"
  # description: text
  # keywords: jsonb (array of strings for matching)
  # embedding: vector (1536 dimensions)
  # is_active: boolean (default true)
  # position: integer (for ordering in UI)

  has_many :content_classifications
  has_many :post_classifications
  has_many :user_channel_subscriptions

  scope :active, -> { where(is_active: true) }
  scope :ordered, -> { order(position: :asc, display_name: :asc) }
end
```

### Migration

```ruby
class CreateIssueChannels < ActiveRecord::Migration[7.1]
  def change
    create_table :issue_channels do |t|
      t.string :name, null: false
      t.string :display_name, null: false
      t.text :description
      t.jsonb :keywords, default: [], null: false
      t.vector :embedding, limit: 1536
      t.boolean :is_active, default: true, null: false
      t.integer :position, default: 0, null: false

      t.timestamps
    end

    add_index :issue_channels, :name, unique: true
    add_index :issue_channels, :is_active
  end
end
```

---

## 3. User Channel Subscriptions

### Context

Users subscribe to channels with weights. Subscriptions are derived from their memories and political profile via LLM evaluation.

### Model

```ruby
class UserChannelSubscription < ApplicationRecord
  # user_id: bigint
  # issue_channel_id: bigint
  # weight: float
  #   - 0.0 = muted (never show)
  #   - 0.5 = reduced
  #   - 1.0 = normal (default)
  #   - 2.0 = boosted
  # derived_from: string ("default", "llm_evaluation", "explicit_feedback")
  # reasoning: text (LLM's explanation)
  # evaluated_at: datetime

  belongs_to :user
  belongs_to :issue_channel

  scope :muted, -> { where(weight: 0.0) }
  scope :boosted, -> { where("weight > 1.0") }
  scope :active, -> { where("weight > 0.0") }

  def muted?
    weight == 0.0
  end

  def boosted?
    weight > 1.0
  end
end
```

### User Model Additions

```ruby
class User < ApplicationRecord
  has_many :user_channel_subscriptions, dependent: :destroy
  has_many :subscribed_channels, through: :user_channel_subscriptions, source: :issue_channel

  after_create :create_default_subscriptions

  def muted_channel_ids
    user_channel_subscriptions.muted.pluck(:issue_channel_id)
  end

  def boosted_channel_ids
    user_channel_subscriptions.boosted.pluck(:issue_channel_id)
  end

  def subscription_for(channel)
    user_channel_subscriptions.find_by(issue_channel: channel)
  end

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
end
```

---

## 4. Subscription Evaluation Service

### Context

When user context changes (new memory, profile update), we re-evaluate their channel subscriptions using an LLM.

### Implementation

```ruby
class SubscriptionEvaluationService
  def initialize(user)
    @user = user
    @profile = user.political_profile
    @memories = user.memories.where(superseded: false).where("confidence >= 50")
  end

  def evaluate!
    context = build_user_context
    channels = IssueChannel.active.pluck(:id, :name, :display_name, :description)

    response = evaluate_with_llm(context, channels)
    apply_weights(response[:channel_weights])

    @user.update!(subscriptions_evaluated_at: Time.current)
  end

  private

  def build_user_context
    {
      origin_story: @profile&.political_origin_story,
      motivation: @profile&.garrys_list_motivation,
      goals: @profile&.political_goals,
      issue_positions: @profile&.issue_positions || [],
      admired_politicians: @profile&.admired_politicians || [],
      disliked_politicians: @profile&.disliked_politicians || [],
      memories: @memories.map { |m|
        { content: m.content, category: m.category, type: m.memory_type, confidence: m.confidence }
      },
      address: @user.full_address,
      districts: @user.districts
    }
  end

  def evaluate_with_llm(context, channels)
    prompt = <<~PROMPT
      Evaluate this user's interest in political issue channels.

      ## User Context

      **Political Origin Story:** #{context[:origin_story] || "Unknown"}
      **Why They Joined:** #{context[:motivation] || "Unknown"}
      **Goals:** #{context[:goals] || "Unknown"}

      **Issue Positions:**
      #{context[:issue_positions].map { |p| "- #{p['issue']}: #{p['stance']} (#{p['confidence']}% confident)" }.join("\n")}

      **Politicians They Admire:**
      #{context[:admired_politicians].map { |p| "- #{p['name']}: #{p['reasons']}" }.join("\n")}

      **Politicians They Dislike:**
      #{context[:disliked_politicians].map { |p| "- #{p['name']}: #{p['reasons']}" }.join("\n")}

      **Memories:**
      #{context[:memories].map { |m| "- [#{m[:category]}] #{m[:content]}" }.join("\n")}

      **Location:** #{context[:address] || "Unknown"}
      **Districts:** #{context[:districts]&.join(", ") || "Unknown"}

      ## Available Channels

      #{channels.map { |id, name, display, desc| "- ID #{id}: #{display} (#{name}) - #{desc}" }.join("\n")}

      ## Task

      Assign weights based on their expressed interests:
      - 2.0 = BOOST: Strong interest, core to their political identity
      - 1.0 = NORMAL: No strong signal
      - 0.5 = REDUCE: Less interested
      - 0.0 = MUTE: Explicitly disinterested or conflicts with values

      Return JSON only:
      {
        "channel_weights": [
          {"channel_id": 1, "weight": 2.0, "reasoning": "User opposes CEO tax"},
          {"channel_id": 2, "weight": 1.0, "reasoning": "No strong signal"}
        ]
      }
    PROMPT

    response = Anthropic::Client.new.messages.create(
      model: "claude-3-5-haiku-20241022",
      max_tokens: 2048,
      messages: [{ role: "user", content: prompt }]
    )

    JSON.parse(response.content.first.text, symbolize_names: true)
  end

  def apply_weights(channel_weights)
    channel_weights.each do |cw|
      subscription = @user.user_channel_subscriptions.find_or_initialize_by(
        issue_channel_id: cw[:channel_id]
      )

      subscription.update!(
        weight: cw[:weight],
        reasoning: cw[:reasoning],
        derived_from: "llm_evaluation",
        evaluated_at: Time.current
      )
    end
  end
end
```

### Triggering Evaluation

```ruby
# In UserMemory
class UserMemory < ApplicationRecord
  after_commit :trigger_subscription_evaluation, on: [:create, :update]

  private

  def trigger_subscription_evaluation
    return if superseded?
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

# Job with debouncing
class EvaluateUserSubscriptionsJob < ApplicationJob
  queue_as :default

  def perform(user_id)
    user = User.find(user_id)

    # Skip if evaluated in last 5 minutes
    return if user.subscriptions_evaluated_at&.> 5.minutes.ago

    SubscriptionEvaluationService.new(user).evaluate!
  end
end
```

---

## 5. Post Worthiness Evaluation

### Context

Not every ContentBundle should become a Post. Before generating, we run an LLM eval to determine if the content is:
- Politically relevant (not personal, tech, or off-topic)
- Substantive enough to warrant a full post
- Not just a low-value retweet or minor reply

This keeps the feed high-signal and prevents noise.

### ContentBundle Fields

```ruby
class AddPostWorthinessToContentBundles < ActiveRecord::Migration[7.1]
  def change
    add_column :content_bundles, :post_worthy, :boolean
    add_column :content_bundles, :post_worthy_reasoning, :text
    add_column :content_bundles, :evaluated_at, :datetime

    add_index :content_bundles, :post_worthy
    add_index :content_bundles, [:post_worthy, :evaluated_at]
  end
end
```

### Evaluation Service

```ruby
class PostWorthinessEvaluator
  HAIKU_MODEL = "claude-3-5-haiku-20241022"

  def initialize(content_bundle)
    @bundle = content_bundle
  end

  def evaluate!
    result = evaluate_with_llm

    @bundle.update!(
      post_worthy: result[:worthy],
      post_worthy_reasoning: result[:reasoning],
      evaluated_at: Time.current
    )

    result[:worthy]
  end

  private

  def evaluate_with_llm
    prompt = <<~PROMPT
      Evaluate whether this content should become a blog post on Garry's List, a civic engagement platform for Bay Area politics.

      ## Content

      #{@bundle.formatted_context}

      ## Criteria for a Post-Worthy Item

      INCLUDE (post_worthy: true):
      - Political commentary on SF/Bay Area/California issues
      - Takes on local politicians, policies, ballot measures
      - Calls to action (email supervisors, attend meetings, vote)
      - Substantive threads explaining political situations
      - Endorsements or critiques of political figures/orgs

      EXCLUDE (post_worthy: false):
      - Personal/lifestyle content (food, travel, family)
      - Tech/startup content (YC, investing, company news)
      - Simple retweets without meaningful commentary
      - Minor replies or acknowledgments
      - National politics without local angle
      - Jokes or memes without substance

      ## Output

      Return JSON only:
      ```json
      {
        "worthy": true,
        "reasoning": "Thread about Prop M tax implications with call to action for business owners"
      }
      ```

      or

      ```json
      {
        "worthy": false,
        "reasoning": "Personal tweet about restaurant recommendation"
      }
      ```
    PROMPT

    response = Anthropic::Client.new.messages.create(
      model: HAIKU_MODEL,
      max_tokens: 256,
      messages: [{ role: "user", content: prompt }]
    )

    JSON.parse(response.content.first.text, symbolize_names: true)
  end
end
```

### Evaluation Job

```ruby
class EvaluatePostWorthinessJob < ApplicationJob
  queue_as :default

  def perform(content_bundle_id)
    bundle = ContentBundle.find(content_bundle_id)

    # Skip if already evaluated
    return if bundle.evaluated_at.present?

    # Skip if not from @garrytan
    return unless bundle.root_content_source&.author_username == "garrytan"

    is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!

    # Only generate post if worthy
    GeneratePostFromBundleJob.perform_later(bundle.id) if is_worthy
  end
end
```

### Updated ContentBundle Callback

```ruby
class ContentBundle < ApplicationRecord
  has_one :post

  after_create :queue_worthiness_evaluation

  scope :worthy, -> { where(post_worthy: true) }
  scope :not_worthy, -> { where(post_worthy: false) }
  scope :unevaluated, -> { where(post_worthy: nil) }

  private

  def queue_worthiness_evaluation
    # Only evaluate Garry's content
    return unless root_content_source&.author_username == "garrytan"

    EvaluatePostWorthinessJob.perform_later(id)
  end
end
```

### Updated Flow

```
ContentBundle created
    ↓
EvaluatePostWorthinessJob
    ↓
PostWorthinessEvaluator (Haiku - fast, cheap)
    ↓
  worthy: true  → GeneratePostFromBundleJob (Opus - expensive)
  worthy: false → Stop, no post created
```

### Admin Visibility

In admin, show ContentBundles with their worthiness status:
- Filter by: all, worthy, not-worthy, unevaluated
- Show reasoning for why something was/wasn't post-worthy
- Allow manual override: "Generate post anyway" for edge cases

---

## 6. Post Generation Pipeline

### Context

When a ContentBundle passes the worthiness evaluation, we generate a Post using Opus 4.5.

### Generation Service

```ruby
class PostGenerationService
  OPUS_MODEL = "claude-opus-4-5-20251101"

  def initialize(content_bundle)
    @bundle = content_bundle
  end

  def generate!
    # Create draft post
    post = Post.create!(
      content_bundle: @bundle,
      author: User.garry_tan,
      title: "Draft: #{@bundle.root_content_source.content.truncate(50)}",
      status: :draft,
      generation_status: :generating,
      visibility: :public
    )

    begin
      structured = generate_with_opus

      post.update!(
        title: structured[:title],
        structured_content: {
          "tldr" => structured[:tldr],
          "call_to_action" => structured[:call_to_action],
          "explainer" => structured[:explainer]
        },
        generation_status: :generated,
        generated_at: Time.current
      )
    rescue => e
      post.update!(generation_status: :failed)
      Rails.logger.error("[PostGeneration] Failed for bundle #{@bundle.id}: #{e.message}")
      raise
    end

    post
  end

  private

  def generate_with_opus
    prompt = build_prompt

    response = Anthropic::Client.new.messages.create(
      model: OPUS_MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }]
    )

    JSON.parse(response.content.first.text, symbolize_names: true)
  end

  def build_prompt
    <<~PROMPT
      Generate a blog post from this political content for Garry's List, a civic engagement platform.

      ## Source Content

      #{@bundle.formatted_context}

      ## Instructions

      Create a post with:

      1. **Title**: Punchy, informative headline (5-10 words)

      2. **TLDR**: 1-2 sentence summary that captures the key point. Be direct and specific.

      3. **Call to Action** (if applicable): If there's something readers should DO (email, attend, sign, call, share), extract it. Include:
         - type: email|attend|sign|call|share
         - text: The action in imperative form ("Email your supervisor")
         - url: Link if available
         - deadline: Date if mentioned
         Set to null if no clear action.

      4. **Explainer**: Full breakdown (3-6 paragraphs) that:
         - Explains what's happening and why it matters
         - Provides context a Bay Area resident needs
         - References specific people, orgs, or policies mentioned
         - Maintains Garry's voice: direct, informed, occasionally spicy

      ## Voice

      Write like a knowledgeable friend explaining local politics - not a news anchor, not a pundit.
      Be substantive. Avoid vague phrases like "this is important." Explain WHY it's important.

      ## Output

      Return valid JSON only:
      ```json
      {
        "title": "...",
        "tldr": "...",
        "call_to_action": {
          "type": "email",
          "text": "Email the Board of Supervisors",
          "url": "mailto:...",
          "deadline": "2024-02-15"
        },
        "explainer": "Full markdown text..."
      }
      ```

      Set call_to_action to null if no action applies.
    PROMPT
  end
end
```

### Generation Job

```ruby
class GeneratePostFromBundleJob < ApplicationJob
  queue_as :default

  def perform(content_bundle_id)
    bundle = ContentBundle.find(content_bundle_id)

    # Skip if post already exists
    return if bundle.post.present?

    # Skip if not from @garrytan
    return unless bundle.root_content_source.author_username == "garrytan"

    PostGenerationService.new(bundle).generate!
  end
end
```

### Trigger on ContentBundle Creation

```ruby
class ContentBundle < ApplicationRecord
  has_one :post

  after_create :queue_post_generation

  private

  def queue_post_generation
    # Only generate for Garry's political content
    return unless root_content_source&.author_username == "garrytan"

    GeneratePostFromBundleJob.perform_later(id)
  end
end
```

### Backfill Rake Task

Generate draft Posts for existing ContentBundles from Jan 1, 2026 onwards:

```ruby
# lib/tasks/posts.rake
namespace :posts do
  desc "Generate draft posts for @garrytan ContentBundles from Jan 1, 2026+"
  task backfill_from_bundles: :environment do
    cutoff_date = Date.new(2026, 1, 1)

    bundles = ContentBundle
      .joins(:root_content_source)
      .where(content_sources: { author_username: "garrytan" })
      .where("content_sources.published_at >= ?", cutoff_date)
      .where.missing(:post)  # Only bundles without posts

    puts "Found #{bundles.count} ContentBundles to process"

    bundles.find_each.with_index do |bundle, index|
      puts "Processing bundle #{bundle.id} (#{index + 1}/#{bundles.count})"
      GeneratePostFromBundleJob.perform_later(bundle.id)
    end

    puts "Queued #{bundles.count} jobs for post generation"
  end
end
```

Run with: `bin/rails posts:backfill_from_bundles`

---

## 7. Feed Service (No Denormalization)

### Context

Feeds are simple filtered queries. No `UserFeedItem` records - just query Posts filtered by user's channel subscriptions.

### Implementation

```ruby
class FeedService
  def initialize(user = nil)
    @user = user
  end

  # Default feed (homepage, logged-out users)
  # Includes ALL published posts: generated from ContentBundles AND manual announcements
  def default_feed(limit: 20, offset: 0)
    Post.published
        .order(published_at: :desc)
        .offset(offset)
        .limit(limit)
  end

  # Personalized feed (logged-in users)
  # Manual posts (no ContentBundle) always show - they're announcements
  # Generated posts are filtered by channel subscriptions
  def user_feed(limit: 20, offset: 0)
    return default_feed(limit: limit, offset: offset) unless @user

    muted_ids = @user.muted_channel_ids

    if muted_ids.empty?
      default_feed(limit: limit, offset: offset)
    else
      # Include posts that:
      # 1. Have no classifications (manual announcements), OR
      # 2. Have at least one classification NOT in muted channels
      Post.published
          .where.not(id: posts_only_in_muted_channels(muted_ids))
          .order(published_at: :desc)
          .offset(offset)
          .limit(limit)
    end
  end

  private

  # Posts where ALL their classifications are in muted channels
  # Posts with NO classifications (manual announcements) are never in this list
  def posts_only_in_muted_channels(muted_ids)
    Post.joins(:post_classifications)
        .group("posts.id")
        .having("COUNT(post_classifications.id) > 0")  # Has classifications
        .having("COUNT(post_classifications.id) = COUNT(CASE WHEN post_classifications.issue_channel_id IN (?) THEN 1 END)", muted_ids)
        .select(:id)
  end
end
```

### Scoring for Boosted Channels (Optional Enhancement)

If you want boosted channels to affect ordering:

```ruby
def user_feed_with_scoring(limit: 20, offset: 0)
  return default_feed(limit: limit, offset: offset) unless @user

  subscriptions = @user.user_channel_subscriptions.index_by(&:issue_channel_id)
  muted_ids = @user.muted_channel_ids

  posts = Post.published
              .where.not(id: posts_only_in_muted_channels(muted_ids))
              .includes(:post_classifications)
              .to_a

  # Score and sort
  # Manual posts (no classifications) get default weight 1.0
  scored = posts.map do |post|
    weights = post.post_classifications.map do |pc|
      subscriptions[pc.issue_channel_id]&.weight || 1.0
    end

    max_weight = weights.any? ? weights.max : 1.0  # Manual posts = 1.0
    recency = Math.exp(-0.05 * (Time.current - post.published_at) / 1.day)

    { post: post, score: max_weight * recency }
  end

  scored.sort_by { |s| -s[:score] }
        .slice(offset, limit)
        .map { |s| s[:post] }
end
```

---

## 8. Async Personalization Annotations

### Context

After feed loads (<200ms), we fire one LLM call to generate personalized annotations for relevant posts. These appear 1-3 seconds later via Turbo Streams.

### Implementation

```ruby
class FeedPersonalizationJob < ApplicationJob
  queue_as :default

  def perform(user_id, post_ids)
    user = User.find(user_id)
    posts = Post.where(id: post_ids).includes(:post_classifications, :issue_channels)
    profile = user.political_profile
    memories = user.memories.where(superseded: false).recent.limit(20)

    annotations = generate_annotations(user, profile, memories, posts)

    Turbo::StreamsChannel.broadcast_update_to(
      "feed_#{user_id}",
      target: "feed-annotations",
      partial: "feeds/annotations",
      locals: { annotations: annotations }
    )
  end

  private

  def generate_annotations(user, profile, memories, posts)
    prompt = <<~PROMPT
      Generate personalized annotations for feed posts.

      ## User Context

      **Issue Positions:**
      #{profile&.issue_positions&.map { |p| "- #{p['issue']}: #{p['stance']}" }&.join("\n") || "None"}

      **Politicians They Admire:**
      #{profile&.admired_politicians&.map { |p| "- #{p['name']}" }&.join(", ") || "None"}

      **Politicians They Dislike:**
      #{profile&.disliked_politicians&.map { |p| "- #{p['name']}" }&.join(", ") || "None"}

      **Memories:**
      #{memories.map { |m| "- [#{m.category}] #{m.content}" }.join("\n")}

      **Location:** #{user.full_address || "Unknown"}
      **Districts:** #{user.districts&.join(", ") || "Unknown"}

      ## Posts

      #{posts.map { |p| "ID #{p.id}: #{p.title}\nTLDR: #{p.tldr}\nChannels: #{p.issue_channels.pluck(:display_name).join(", ")}" }.join("\n\n")}

      ## Task

      For posts where user context creates a meaningful connection, write 1-2 sentence annotations.

      Reference specific things we know:
      - "You mentioned opposing the CEO tax - here's the latest"
      - "This affects District 7, where you live"
      - "Matt Mahan, who you admire, is involved"
      - "This relates to your concern about police staffing"

      DO NOT annotate if connection is generic. Most posts should NOT have annotations.

      Return JSON:
      {
        "annotations": [
          {"post_id": 123, "text": "..."}
        ]
      }
    PROMPT

    response = Anthropic::Client.new.messages.create(
      model: "claude-3-5-haiku-20241022",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }]
    )

    JSON.parse(response.content.first.text, symbolize_names: true)[:annotations]
  end
end
```

### Controller Integration

```ruby
class FeedsController < ApplicationController
  def show
    feed_service = FeedService.new(current_user)
    @posts = current_user ? feed_service.user_feed : feed_service.default_feed

    # Trigger async personalization for logged-in users
    if current_user && @posts.any?
      FeedPersonalizationJob.perform_later(current_user.id, @posts.map(&:id))
    end
  end
end
```

---

## 9. Thumbs Down Feedback (Inline Chat Widget)

### Context

Users can give feedback on feed posts via a thumbs down button. This opens an inline mini-chat widget where they can explain what they didn't like. When they submit, it opens a new window with the full chat, pre-populated with context about the post.

The chat agent then:
1. Processes the feedback
2. Saves relevant memories
3. Triggers subscription re-evaluation
4. User's feed adjusts based on their feedback

### User Flow

```
┌─────────────────────────────────────────────────────────┐
│ Post: CEO Tax Fight Heats Up                            │
│ TLDR: Labor and business preparing dueling measures...  │
│                                                         │
│                                            👍  👎       │
└─────────────────────────────────────────────────────────┘
                                              │
                                              ▼ (user clicks 👎)
┌─────────────────────────────────────────────────────────┐
│ Post: CEO Tax Fight Heats Up                            │
│ ┌─────────────────────────────────────────────────────┐ │
│ │ What didn't you like about this?                    │ │
│ │                                                     │ │
│ │ [I don't care about business tax stuff          ]  │ │
│ │                                                     │ │
│ │                              [Submit Feedback]      │ │
│ └─────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────┘
                                              │
                                              ▼ (user submits)
                              Opens /chat?post_id=123&feedback=...
                              Chat agent has full post context
```

### Implementation

**Route:**

```ruby
# config/routes.rb
resources :posts, only: [] do
  member do
    get :feedback  # Opens chat with post context
  end
end
```

**Controller:**

```ruby
class PostsController < ApplicationController
  def feedback
    @post = Post.find(params[:id])
    feedback_text = params[:feedback]

    # Create a new conversation with post context
    @conversation = current_user.chat_conversations.create!(
      title: "Feedback: #{@post.title.truncate(30)}",
      metadata: {
        feedback_for_post_id: @post.id,
        feedback_for_post_url: post_url(@post),
        initial_feedback: feedback_text
      }
    )

    # Redirect to chat with the conversation
    redirect_to chat_path(conversation_id: @conversation.id)
  end
end
```

**Chat Agent Context:**

When the chat loads with a feedback conversation, the system prompt includes:

```ruby
# In ChatResponderService, when building context
def feedback_context
  return nil unless @conversation.metadata&.dig("feedback_for_post_id")

  post = Post.find(@conversation.metadata["feedback_for_post_id"])

  <<~CONTEXT
    ## Feedback Context

    The user is providing feedback about this post:

    **Title:** #{post.title}
    **TLDR:** #{post.tldr}
    **URL:** #{@conversation.metadata["feedback_for_post_url"]}
    **Channels:** #{post.issue_channels.pluck(:display_name).join(", ")}

    **Their initial feedback:** "#{@conversation.metadata["initial_feedback"]}"

    Your job:
    1. Acknowledge their feedback
    2. Ask clarifying questions if needed (do they want less of this topic entirely? just this specific angle?)
    3. Save appropriate memories based on their preferences
    4. Let them know their feed will adjust based on this feedback

    Be conversational, not robotic. "Got it, you're not interested in business tax stuff. I'll show you less of that."
  CONTEXT
end
```

**Inline Widget (Stimulus Controller):**

```javascript
// app/javascript/controllers/feedback_controller.js
import { Controller } from "@hotwired/stimulus"

export default class extends Controller {
  static targets = ["widget", "input", "button"]
  static values = { postId: Number }

  toggle() {
    this.widgetTarget.classList.toggle("hidden")
    if (!this.widgetTarget.classList.contains("hidden")) {
      this.inputTarget.focus()
    }
  }

  submit(event) {
    event.preventDefault()
    const feedback = this.inputTarget.value.trim()
    if (!feedback) return

    // Open chat in new window/tab with feedback context
    const url = `/posts/${this.postIdValue}/feedback?feedback=${encodeURIComponent(feedback)}`
    window.open(url, '_blank')

    // Close the widget
    this.widgetTarget.classList.add("hidden")
    this.inputTarget.value = ""
  }
}
```

**Feed Item Partial:**

```erb
<%# app/views/feeds/_post_card.html.erb %>
<article class="feed-post" data-controller="feedback" data-feedback-post-id-value="<%= post.id %>">
  <h2><%= link_to post.title, post_path(post) %></h2>

  <% if post.tldr.present? %>
    <p class="tldr"><%= post.tldr %></p>
  <% end %>

  <% if post.has_call_to_action? %>
    <div class="cta">
      <%= link_to post.call_to_action["text"], post.call_to_action["url"], class: "btn" %>
    </div>
  <% end %>

  <div class="actions">
    <button data-action="click->feedback#toggle" class="thumbs-down">👎</button>
  </div>

  <div data-feedback-target="widget" class="feedback-widget hidden">
    <p>What didn't you like about this?</p>
    <textarea data-feedback-target="input" placeholder="I don't care about..."></textarea>
    <button data-action="click->feedback#submit" data-feedback-target="button">
      Submit Feedback
    </button>
  </div>
</article>
```

### Data Flow

```
User clicks 👎 on post
  → Inline widget appears
    → User types feedback, clicks submit
      → New tab opens: /posts/123/feedback?feedback=...
        → PostsController#feedback creates ChatConversation with metadata
          → Redirects to /chat?conversation_id=...
            → ChatResponderService sees feedback context
              → Agent processes feedback, saves memories
                → UserMemory after_commit triggers subscription evaluation
                  → User's channel weights update
                    → Next feed load reflects preferences
```

---

## 10. Admin UI for Post Review

### Context

Admin reviews generated posts, can edit content, and approves for publication.

### Routes

```ruby
# config/routes.rb
namespace :admin do
  resources :posts do
    member do
      patch :approve
      patch :reject
      post :regenerate
    end
    collection do
      get :pending_review
    end
  end

  resources :issue_channels
end
```

### Controller

```ruby
class Admin::PostsController < Admin::BaseController
  def pending_review
    @posts = Post.pending_review.includes(:content_bundle).order(generated_at: :desc)
  end

  def edit
    @post = Post.find(params[:id])
  end

  def update
    @post = Post.find(params[:id])

    if @post.update(post_params)
      @post.update!(generation_status: :edited) if @post.generation_status_generated?
      redirect_to admin_post_path(@post), notice: "Post updated"
    else
      render :edit
    end
  end

  def approve
    @post = Post.find(params[:id])
    @post.update!(
      status: :published,
      published_at: Time.current,
      approved_at: Time.current,
      approved_by: current_user
    )
    redirect_to admin_posts_pending_review_path, notice: "Post published!"
  end

  def reject
    @post = Post.find(params[:id])
    @post.update!(status: :archived)
    redirect_to admin_posts_pending_review_path, notice: "Post archived"
  end

  def regenerate
    @post = Post.find(params[:id])
    PostGenerationService.new(@post.content_bundle).generate!
    redirect_to edit_admin_post_path(@post), notice: "Post regenerated"
  end

  private

  def post_params
    params.require(:post).permit(
      :title,
      :visibility,
      structured_content: [:tldr, :explainer, call_to_action: [:type, :text, :url, :deadline]],
      post_classification_ids: []
    )
  end
end
```

---

## 11. Ontology Evolution

### Context

New issues emerge from Garry's tweets. Weekly job clusters orphan content and proposes new channels.

### ProposedChannel Model

```ruby
class ProposedChannel < ApplicationRecord
  # suggested_name: string
  # suggested_display_name: string
  # suggested_description: text
  # sample_content_source_ids: jsonb
  # status: string (pending, approved, dismissed)
  # reviewed_at: datetime
  # reviewed_by_id: bigint
  # created_issue_channel_id: bigint

  enum :status, { pending: "pending", approved: "approved", dismissed: "dismissed" }

  def approve!(admin_user)
    channel = IssueChannel.create!(
      name: suggested_name,
      display_name: suggested_display_name,
      description: suggested_description
    )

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

    channel
  end
end
```

### Weekly Evolution Job

```ruby
class OntologyEvolutionJob < ApplicationJob
  queue_as :low

  MIN_CLUSTER_SIZE = 5
  LOOKBACK_DAYS = 30

  def perform
    # Find Garry's recent content without strong classifications
    orphans = ContentSource.garry_tweets
                           .where("published_at > ?", LOOKBACK_DAYS.days.ago)
                           .where(needs_ontology_review: true)

    return if orphans.count < MIN_CLUSTER_SIZE

    clusters = EmbeddingClusterer.cluster(orphans, min_size: MIN_CLUSTER_SIZE)

    clusters.each do |cluster|
      suggestion = ChannelSuggestionService.suggest(cluster)

      ProposedChannel.create!(
        suggested_name: suggestion[:name],
        suggested_display_name: suggestion[:display_name],
        suggested_description: suggestion[:description],
        sample_content_source_ids: cluster.pluck(:id).first(10),
        status: :pending
      )
    end
  end
end
```

---

## Migration Plan

### Phase 1: Models & Infrastructure

1. Create `IssueChannel` model and migration
2. Create `ContentClassification` model and migration
3. Create `PostClassification` model and migration
4. Enhance `Post` model (add content_bundle_id, structured_content, generation_status)
5. Create `UserChannelSubscription` model and migration
6. Add `subscriptions_evaluated_at` to User

### Phase 2: Ontology Bootstrap

7. Bootstrap initial ontology from Garry's X archive (15-25 channels)
8. Classify all existing ContentSources into channels
9. Create default subscriptions for existing users

### Phase 3: Worthiness Evaluation & Generation Pipeline

10. Add `post_worthy`, `post_worthy_reasoning`, `evaluated_at` to ContentBundle
11. Implement `PostWorthinessEvaluator` (Haiku-based)
12. Add `EvaluatePostWorthinessJob`
13. Implement `PostGenerationService` (Opus-based)
14. Add `GeneratePostFromBundleJob`
15. Wire ContentBundle creation to trigger worthiness evaluation → generation
16. Backfill: Evaluate and generate Posts for @garrytan ContentBundles from Jan 1, 2026+
17. Admin UI for reviewing/editing/approving posts

### Phase 4: Feed Integration

18. Implement `FeedService`
19. Update FeedsController to use new service
20. Implement `FeedPersonalizationJob`
21. Add Turbo Stream views for annotations
22. Add thumbs down feedback widget (Stimulus controller, PostsController#feedback)

### Phase 5: Subscription Evaluation

23. Implement `SubscriptionEvaluationService`
24. Add callbacks to UserMemory and UserPoliticalProfile
25. Create `EvaluateUserSubscriptionsJob`

### Phase 6: Ontology Evolution

26. Create `ProposedChannel` model
27. Implement `OntologyEvolutionJob`
28. Admin UI for proposed channels

### Phase 7: Cleanup

29. Remove `FeedGeneratorAgent`
30. Remove old feed services
31. Update tests

---

## Key Data Flows

### New Tweet → Published Post

```
@garrytan tweets
  → XIngestionJob creates ContentSource
    → ThreadIngestionService creates ContentBundle
      → after_create triggers EvaluatePostWorthinessJob
        → PostWorthinessEvaluator (Haiku) determines if post-worthy
          → worthy: false → Stop, ContentBundle marked as not worthy
          → worthy: true → GeneratePostFromBundleJob triggered
            → PostGenerationService (Opus) creates Post
              → Post created (status: draft, generation_status: generated)
                → Post inherits classifications from ContentBundle
                  → Admin reviews in /admin/posts/pending_review
                    → Admin approves → Post.status = published
                      → Appears in feeds
```

### User Context → Subscriptions

```
User chats
  → SaveMemoryTool creates UserMemory
    → after_commit triggers EvaluateUserSubscriptionsJob
      → SubscriptionEvaluationService reads memories + profile
        → LLM evaluates channel weights
          → UserChannelSubscription records updated
            → Next feed load reflects new preferences
```

### Feed Load → Personalized Annotations

```
User loads /feed
  → FeedService.user_feed queries Posts filtered by subscriptions
    → Response in <200ms
      → FeedPersonalizationJob.perform_later
        → LLM generates annotations from memories/profile
          → Turbo Stream broadcasts to "feed_#{user_id}"
            → Annotations appear next to relevant posts (1-3s)
```

### Thumbs Down Feedback → Subscription Update

```
User clicks 👎 on post
  → Inline widget appears, user types feedback
    → Submit opens /posts/:id/feedback?feedback=...
      → Creates ChatConversation with post context in metadata
        → Redirects to /chat with conversation
          → Chat agent sees feedback context, processes it
            → SaveMemoryTool creates UserMemory
              → Triggers subscription re-evaluation
                → Channel weights update
                  → Next feed load reflects preferences
```

---

## Success Metrics

| Metric | Current (v0.7.1) | Target (v2) |
|--------|------------------|-------------|
| Feed latency (p99) | 1-3 seconds | <200ms |
| Cost per feed load | ~$0.01-0.02 | $0 (query only) |
| Annotation latency | N/A | 1-3 seconds async |
| Post generation cost | N/A | ~$0.10 per post (Opus) |
| Subscription eval cost | N/A | ~$0.005 per profile change |

---

## Files Summary

### New Models
- `app/models/issue_channel.rb`
- `app/models/content_classification.rb`
- `app/models/post_classification.rb`
- `app/models/user_channel_subscription.rb`
- `app/models/proposed_channel.rb`

### New Services
- `app/services/feed_service.rb`
- `app/services/post_worthiness_evaluator.rb` (Haiku - determines if ContentBundle is post-worthy)
- `app/services/post_generation_service.rb` (Opus - generates Post from worthy ContentBundle)
- `app/services/subscription_evaluation_service.rb`
- `app/services/tweet_classifier_service.rb`
- `app/services/ontology_bootstrap_service.rb`
- `app/services/embedding_clusterer.rb`
- `app/services/channel_suggestion_service.rb`

### New Jobs
- `app/jobs/evaluate_post_worthiness_job.rb`
- `app/jobs/generate_post_from_bundle_job.rb`
- `app/jobs/evaluate_user_subscriptions_job.rb`
- `app/jobs/feed_personalization_job.rb`
- `app/jobs/ontology_evolution_job.rb`

### New Controllers
- `app/controllers/admin/issue_channels_controller.rb`
- `app/controllers/admin/proposed_channels_controller.rb`

### New JavaScript
- `app/javascript/controllers/feedback_controller.js` (Stimulus controller for thumbs down widget)

### New Views
- `app/views/feeds/_post_card.html.erb` (feed item with thumbs down widget)
- `app/views/feeds/_annotations.html.erb` (Turbo Stream annotations)

### Modified Controllers
- `app/controllers/posts_controller.rb` (add #feedback action for thumbs down flow)
- `app/controllers/feeds_controller.rb` (use new FeedService)

### Modified Models
- `app/models/user.rb` (subscriptions association, muted_channel_ids)
- `app/models/post.rb` (content_bundle, structured_content, generation_status)
- `app/models/content_bundle.rb` (has_one :post, post_worthy fields, queue worthiness evaluation)
- `app/models/user_memory.rb` (callback to trigger evaluation)
- `app/models/user_political_profile.rb` (callback to trigger evaluation)

### Deprecated (Phase 7)
- `app/services/feed_generator_agent.rb`
- `app/services/user_feed_service.rb`
- `app/services/default_feed_service.rb`
- `app/services/feed_tools/*.rb`
