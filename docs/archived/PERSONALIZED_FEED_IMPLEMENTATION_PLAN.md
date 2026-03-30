# Personalized Feed Implementation Plan

## Overview

Replace the static blog-focused homepage with a dynamic, personalized feed powered by a fast LLM (Haiku). Logged-in users see a full-page personalized feed; anonymous users see a default feed of Garry's political takes with AI-generated explainers.

---

## Architecture Summary

```
┌─────────────────────────────────────────────────────────────┐
│                      User Visits Homepage                    │
└─────────────────────────────────────────────────────────────┘
                              │
              ┌───────────────┴───────────────┐
              ▼                               ▼
      [Anonymous User]                [Logged-In User]
              │                               │
              ▼                               ▼
   ┌──────────────────┐           ┌──────────────────────┐
   │ pages/home.html  │           │ pages/feed.html      │
   │ Hero + Default   │           │ Full-page personalized│
   │ Feed + Team      │           │ feed                  │
   └──────────────────┘           └──────────────────────┘
              │                               │
              ▼                               ▼
   ┌──────────────────┐           ┌──────────────────────┐
   │ DefaultFeedService│           │ UserFeedService      │
   │ Cache: 4 hours   │           │ Cache: 1 hour/user   │
   └──────────────────┘           └──────────────────────┘
              │                               │
              └───────────────┬───────────────┘
                              ▼
                 ┌──────────────────────┐
                 │ FeedGeneratorAgent   │
                 │ (Claude Haiku + Tools)│
                 └──────────────────────┘
                              │
              ┌───────────────┼───────────────┐
              ▼               ▼               ▼
        [RAG Search]    [User Context]   [Content Bundles]
```

---

## Phase 1: ContentBundle for All Content

**Goal:** Every feedable ContentSource gets a ContentBundle, making bundles the universal feed unit.

### 1.1 Update ContentBundleBuilder

**File:** `app/services/content_bundle_builder.rb`

Change the builder to always create a bundle, even for standalone content:

```ruby
def build
  # Remove early return for singles
  bundle_type = determine_bundle_type

  # Find or create bundle
  bundle = ContentBundle.find_or_initialize_by(root_content_source: @root_source)
  bundle.assign_attributes(
    bundle_type: bundle_type,
    metadata: build_metadata
  )
  bundle.save!

  # Build items...
  bundle
end

private

def determine_bundle_type
  if thread_sources.any? && quoted_sources.any?
    :quote_thread
  elsif thread_sources.any?
    :thread
  elsif quoted_sources.any?
    :quote_thread
  else
    :single  # Now used instead of returning nil
  end
end
```

### 1.2 Update PublicationSyncJob

**File:** `app/jobs/publication_sync_job.rb`

After creating each article ContentSource, create its bundle:

```ruby
# After ContentIngestionService.new(article_source).ingest
ContentBundleBuilder.new(article_source).build
```

### 1.3 Add Feed Columns to ContentBundle

**Migration:** `db/migrate/XXXXXX_add_feed_fields_to_content_bundles.rb`

```ruby
class AddFeedFieldsToContentBundles < ActiveRecord::Migration[8.0]
  def change
    add_column :content_bundles, :feed_eligible, :boolean, default: true
    add_column :content_bundles, :display_headline, :string
    add_column :content_bundles, :primary_author, :string
    add_column :content_bundles, :published_at, :datetime

    add_index :content_bundles, [:feed_eligible, :published_at]
    add_index :content_bundles, :published_at
  end
end
```

### 1.4 Backfill Bundles for Existing Content

**Task:** `lib/tasks/backfill_bundles.rake`

```ruby
namespace :feed do
  desc "Create bundles for all standalone ContentSources"
  task backfill_bundles: :environment do
    # Tweets without bundles
    ContentSource.tweet.where.missing(:content_bundle).find_each do |source|
      ContentBundleBuilder.new(source).build
      print "."
    end

    # Articles without bundles
    ContentSource.where(source_type: [:blog_post, :news, :substack])
                 .where.missing(:content_bundle)
                 .find_each do |source|
      ContentBundleBuilder.new(source).build
      print "."
    end

    puts "\nDone!"
  end
end
```

---

## Phase 2: Feed Generator Agent

**Goal:** LLM-powered feed generation with RAG tools.

### 2.1 FeedGeneratorAgent

**File:** `app/services/feed_generator_agent.rb`

```ruby
class FeedGeneratorAgent
  HAIKU_MODEL = "claude-3-5-haiku-20241022"
  MAX_FEED_ITEMS = 10

  def initialize(user = nil)
    @user = user
    @client = Anthropic::Client.new
  end

  def generate
    response = @client.messages.create(
      model: HAIKU_MODEL,
      max_tokens: 4096,
      system: build_system_prompt,
      messages: [{ role: "user", content: "Generate my personalized feed for today." }],
      tools: tools_definition
    )

    process_response(response)
  end

  def self.generate_default
    new(nil).generate
  end

  private

  def build_system_prompt
    if @user
      ExplainerPromptBuilder.personalized(@user)
    else
      ExplainerPromptBuilder.default
    end
  end

  def tools_definition
    [
      FeedTools::GetGarryTweets.definition,
      FeedTools::SearchRecentContent.definition,
      FeedTools::GetUserProfile.definition,
      FeedTools::GetTrendingBundles.definition
    ]
  end

  def process_response(response)
    # Handle tool use loop, extract final feed items
    # Returns array of feed item hashes
  end
end
```

### 2.2 Feed Tools

**Directory:** `app/services/feed_tools/`

#### GetGarryTweets
```ruby
# app/services/feed_tools/get_garry_tweets.rb
module FeedTools
  class GetGarryTweets < BaseTool
    def self.definition
      {
        name: "get_garry_tweets",
        description: "Get recent political tweets from @garrytan",
        input_schema: {
          type: "object",
          properties: {
            since_hours: { type: "integer", description: "Hours to look back (default 24)" },
            limit: { type: "integer", description: "Max tweets to return (default 20)" }
          }
        }
      }
    end

    def call(since_hours: 24, limit: 20)
      garry_account = XAccount.find_by(username: "garrytan")
      return [] unless garry_account

      bundles = ContentBundle
        .joins(:root_content_source)
        .where(root_content_source: {
          source_type: :tweet,
          organization: garry_account.organization
        })
        .where("content_sources.published_at > ?", since_hours.hours.ago)
        .order("content_sources.published_at DESC")
        .limit(limit)
        .includes(root_content_source: :content_chunks)

      bundles.map { |b| bundle_to_hash(b) }
    end
  end
end
```

#### SearchRecentContent
```ruby
# app/services/feed_tools/search_recent_content.rb
module FeedTools
  class SearchRecentContent < BaseTool
    def self.definition
      {
        name: "search_recent_content",
        description: "Search recent tweets and articles by topic",
        input_schema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
            since_days: { type: "integer", description: "Days to look back (default 7)" },
            content_types: {
              type: "array",
              items: { type: "string", enum: ["tweet", "blog_post", "news"] },
              description: "Filter by content type"
            }
          },
          required: ["query"]
        }
      }
    end

    def call(query:, since_days: 7, content_types: nil)
      # Use existing RAG infrastructure
      chunks = ContentChunk.search_by_embedding(
        EmbeddingService.generate(query),
        limit: 30
      ).where("content_sources.published_at > ?", since_days.days.ago)

      if content_types
        chunks = chunks.where(content_sources: { source_type: content_types })
      end

      # Group by bundle and return
      bundle_ids = chunks.map { |c| c.content_source.content_bundle&.id }.compact.uniq
      ContentBundle.where(id: bundle_ids).map { |b| bundle_to_hash(b) }
    end
  end
end
```

#### GetUserProfile
```ruby
# app/services/feed_tools/get_user_profile.rb
module FeedTools
  class GetUserProfile < BaseTool
    def self.definition
      {
        name: "get_user_profile",
        description: "Get the current user's political profile and memories",
        input_schema: { type: "object", properties: {} }
      }
    end

    def initialize(user)
      @user = user
    end

    def call
      return nil unless @user

      {
        political_profile: political_profile_summary,
        memories: recent_memories,
        issue_positions: issue_positions
      }
    end

    private

    def political_profile_summary
      profile = @user.political_profile
      return nil unless profile

      {
        origin_story: profile.political_origin_story,
        goals: profile.political_goals,
        admired_politicians: profile.admired_politicians,
        disliked_politicians: profile.disliked_politicians
      }
    end

    def recent_memories
      @user.memories
           .active
           .high_confidence
           .limit(15)
           .pluck(:content)
    end

    def issue_positions
      @user.political_profile&.issue_positions || []
    end
  end
end
```

### 2.3 Explainer Prompt Builder

**File:** `app/services/explainer_prompt_builder.rb`

```ruby
class ExplainerPromptBuilder
  def self.personalized(user)
    new(user).build_personalized
  end

  def self.default
    new(nil).build_default
  end

  def initialize(user)
    @user = user
  end

  def build_personalized
    <<~PROMPT
      You are generating a personalized feed for a Garry's List member.

      ## About the User
      Name: #{@user.name}
      Member since: #{@user.created_at.strftime("%B %Y")}

      ## Their Political Profile
      #{format_political_profile}

      ## What They've Told Us (Memories)
      #{format_memories}

      ## Your Task

      Use the available tools to find recent content (last 24-48 hours) that
      matters to this specific user. For each piece of content, generate a
      personalized explainer.

      ### Explainer Guidelines

      **Tone:** Write like a politically-savvy friend who remembers what they
      care about. Be direct, not deferential.

      **Structure:**
      1. Lead with why this matters to THEM specifically (reference their
         memories, issues, situation naturally — not formulaically)
      2. Connect to their broader values and interests
      3. If needed, explain California/governance context
      4. Include direct quotes from the source

      **Examples of good tone:**
      - "Your landlord situation in the Mission — this is exactly what Garry's
        talking about. The new tenant protection law..."
      - "You mentioned your daughter couldn't get Algebra in middle school.
        SFUSD board is voting on this tomorrow."
      - "Remember when you said SF feels less safe walking to BART? Garry just
        got the crime stats and they're wild..."

      **NOT this:**
      - "Based on your stated interest in housing policy..."
      - "Given your previous mentions of education concerns..."

      ### Call to Action Detection

      Watch for specific calls to action in tweets:
      - "Email your supervisor"
      - "Fill out this form"
      - "Show up to this meeting"
      - "Sign this petition"
      - "Join this group"

      When you find one, extract it with deadline if mentioned. Use commanding
      but friendly language:
      - "Email them tonight. Takes 2 minutes."
      - "Show up Tuesday. They count heads."
      - "Sign before Friday — they're 200 short."

      ### Skip Criteria

      Skip generating an explainer if the tweet:
      - Is too short/trivial (just a link, emoji, "lol")
      - Doesn't further Garry's List goals
      - Isn't noteworthy (routine RT without commentary)
      - Duplicates a topic you've already covered in this feed

      ### Output Format

      Return a JSON array of feed items:

      ```json
      {
        "feed_items": [
          {
            "type": "explainer",
            "bundle_id": 123,
            "headline": "SFUSD algebra vote is tomorrow",
            "explainer_markdown": "You mentioned your daughter...",
            "tweet_embed": {
              "author_username": "garrytan",
              "author_name": "Garry Tan",
              "text": "The tweet text...",
              "url": "https://x.com/...",
              "created_at": "2024-01-15T10:30:00Z",
              "metrics": { "likes": 234, "retweets": 56 }
            },
            "article_preview": {
              "title": "SF Chronicle: Board to vote...",
              "url": "https://...",
              "image_url": "https://...",
              "source_name": "SF Chronicle"
            },
            "call_to_action": {
              "type": "email",
              "target": "SFUSD Board",
              "action": "Tell them to bring back 8th grade algebra",
              "url": "https://sfusd.edu/contact",
              "deadline": "Tomorrow, 6pm"
            },
            "relevance_tags": ["education", "sfusd"]
          },
          {
            "type": "blog_post",
            "post_id": 456,
            "headline": "Why the DA recall matters",
            "excerpt": "First paragraph...",
            "image_url": "https://...",
            "url": "/posts/da-recall",
            "call_to_action": null
          }
        ]
      }
      ```

      Generate up to 10 feed items, prioritized by relevance to this user.
    PROMPT
  end

  def build_default
    <<~PROMPT
      You are generating the default feed for Garry's List — shown to anonymous
      visitors and new members who haven't built a profile yet.

      ## Your Task

      Use the available tools to find Garry's recent political tweets (last
      24-48 hours) and generate explainers that help a general California
      audience understand why they matter.

      ### Audience

      Assume a politically-engaged Californian who:
      - Cares about good governance
      - Wants to understand SF/CA politics
      - May not know all the context
      - Is open to pragmatic, non-partisan takes

      ### Explainer Guidelines

      **Tone:** Informative but not dry. Explain like a smart friend who
      follows politics closely.

      **Structure:**
      1. Why this matters for California/SF
      2. The context someone might be missing
      3. What Garry's take is and why
      4. Direct quotes

      ### Call to Action Detection

      Same as personalized — extract CTAs with deadlines, use friendly
      commanding language.

      ### Skip Criteria

      Same as personalized — skip trivial, off-topic, or unnoteworthy tweets.

      ### Output Format

      Same JSON structure as personalized feed. Generate up to 10 items.
    PROMPT
  end

  private

  def format_political_profile
    profile = @user&.political_profile
    return "No profile yet." unless profile

    parts = []
    parts << "Origin story: #{profile.political_origin_story}" if profile.political_origin_story.present?
    parts << "Goals: #{profile.political_goals}" if profile.political_goals.present?

    if profile.issue_positions.present?
      positions = profile.issue_positions.map { |p| "#{p['issue']}: #{p['stance']}" }
      parts << "Issue positions:\n#{positions.join("\n")}"
    end

    if profile.admired_politicians.present?
      names = profile.admired_politicians.map { |p| p['name'] }
      parts << "Admires: #{names.join(', ')}"
    end

    if profile.disliked_politicians.present?
      names = profile.disliked_politicians.map { |p| p['name'] }
      parts << "Dislikes: #{names.join(', ')}"
    end

    parts.join("\n\n")
  end

  def format_memories
    memories = @user&.memories&.active&.high_confidence&.limit(15)
    return "No memories yet." if memories.blank?

    memories.map { |m| "- #{m.content}" }.join("\n")
  end
end
```

---

## Phase 3: Feed Services

**Goal:** Caching layer and service interface.

### 3.1 UserFeedService

**File:** `app/services/user_feed_service.rb`

```ruby
class UserFeedService
  CACHE_TTL = 1.hour

  def initialize(user)
    @user = user
  end

  def cached_feed
    Rails.cache.fetch(cache_key, expires_in: CACHE_TTL) do
      generate_feed
    end
  end

  def refresh!
    Rails.cache.delete(cache_key)
    cached_feed
  end

  private

  def cache_key
    "feed:user:#{@user.id}:v1"
  end

  def generate_feed
    raw_feed = FeedGeneratorAgent.new(@user).generate

    # Post-process: render HTML, validate bundle IDs, etc.
    raw_feed[:feed_items].map do |item|
      process_feed_item(item)
    end
  end

  def process_feed_item(item)
    case item[:type]
    when "explainer"
      process_explainer(item)
    when "blog_post"
      process_blog_post(item)
    else
      item
    end
  end

  def process_explainer(item)
    item[:explainer_html] = MarkdownRenderer.render(item[:explainer_markdown])
    item[:bundle] = ContentBundle.find_by(id: item[:bundle_id])
    item
  end

  def process_blog_post(item)
    item[:post] = Post.find_by(id: item[:post_id])
    item
  end
end
```

### 3.2 DefaultFeedService

**File:** `app/services/default_feed_service.rb`

```ruby
class DefaultFeedService
  CACHE_TTL = 4.hours
  CACHE_KEY = "feed:default:v1"

  def self.cached_feed
    Rails.cache.fetch(CACHE_KEY, expires_in: CACHE_TTL) do
      new.generate_feed
    end
  end

  def self.refresh!
    Rails.cache.delete(CACHE_KEY)
    cached_feed
  end

  def generate_feed
    raw_feed = FeedGeneratorAgent.generate_default

    raw_feed[:feed_items].map do |item|
      process_feed_item(item)
    end
  end

  private

  def process_feed_item(item)
    # Same processing as UserFeedService
    case item[:type]
    when "explainer"
      item[:explainer_html] = MarkdownRenderer.render(item[:explainer_markdown])
      item[:bundle] = ContentBundle.find_by(id: item[:bundle_id])
    when "blog_post"
      item[:post] = Post.find_by(id: item[:post_id])
    end
    item
  end
end
```

---

## Phase 4: Homepage & Navigation Changes

### 4.1 Update PagesController

**File:** `app/controllers/pages_controller.rb`

```ruby
class PagesController < ApplicationController
  def home
    if authenticated?
      @feed = UserFeedService.new(Current.user).cached_feed
      @feed_period = params[:period] || "today"
      render :feed
    else
      @feed = DefaultFeedService.cached_feed
      @team_members = TeamMember.active.ordered
      render :home
    end
  end
end
```

### 4.2 Update Home View (Anonymous)

**File:** `app/views/pages/home.html.erb`

Replace the blog posts section with the default feed:

```erb
<%# Hero section stays the same %>

<%# Replace "Recent posts" section with: %>
<section class="bg-white py-16">
  <div class="max-w-4xl mx-auto px-4 sm:px-6">
    <div class="mb-8">
      <h2 class="text-2xl font-display font-light text-earth-dark">The Feed</h2>
      <p class="text-hills mt-1">What's happening in California politics</p>
    </div>

    <div class="space-y-6">
      <% @feed.each do |item| %>
        <%= render "feeds/feed_item", item: item %>
      <% end %>
    </div>

    <% if @feed.empty? %>
      <p class="text-center text-hills py-8">
        Check back soon for updates.
      </p>
    <% end %>
  </div>
</section>

<%# Team section stays the same %>
```

### 4.3 Create Feed View (Logged In)

**File:** `app/views/pages/feed.html.erb`

```erb
<div class="min-h-screen bg-fog">
  <div class="max-w-3xl mx-auto px-4 sm:px-6 py-8">
    <%# Header %>
    <div class="flex justify-between items-center mb-8">
      <div>
        <h1 class="text-2xl font-display font-light text-earth-dark">Your Feed</h1>
        <p class="text-hills mt-1">Content picked for you</p>
      </div>

      <div class="flex gap-2">
        <%= link_to "Today", root_path(period: "today"),
            class: "px-4 py-2 rounded-lg text-sm #{@feed_period == 'today' ? 'bg-bridge text-white' : 'bg-white text-earth hover:bg-gray-50'}" %>
        <%= link_to "This Week", root_path(period: "week"),
            class: "px-4 py-2 rounded-lg text-sm #{@feed_period == 'week' ? 'bg-bridge text-white' : 'bg-white text-earth hover:bg-gray-50'}" %>
      </div>
    </div>

    <%# Feed Items %>
    <div class="space-y-6">
      <% @feed.each do |item| %>
        <%= render "feeds/feed_item", item: item %>
      <% end %>
    </div>

    <%# Empty State %>
    <% if @feed.empty? %>
      <div class="bg-white rounded-xl p-8 text-center">
        <p class="text-earth mb-4">No new content today.</p>
        <p class="text-hills text-sm">
          <%= link_to "Chat with Garry", chat_path, class: "text-bridge underline" %>
          to tell us more about what you care about.
        </p>
      </div>
    <% end %>

    <%# Personalization prompt if sparse profile %>
    <% if @feed.length < 5 && Current.user.memories.count < 3 %>
      <div class="mt-8 bg-bridge/10 border border-bridge/20 rounded-xl p-6">
        <p class="text-earth">
          <strong>Want more personalized content?</strong><br>
          <span class="text-hills">
            <%= link_to "Chat with Garry", chat_path, class: "text-bridge underline" %>
            to tell us about your political interests and we'll customize your feed.
          </span>
        </p>
      </div>
    <% end %>
  </div>
</div>
```

### 4.4 Update Navigation

**File:** `app/views/layouts/_navbar.html.erb` (or equivalent)

```erb
<nav class="bg-white border-b border-gray-200">
  <div class="max-w-6xl mx-auto px-4 sm:px-6">
    <div class="flex justify-between items-center h-16">
      <%# Logo %>
      <%= link_to root_path do %>
        <%= image_tag "logo.png", alt: "Garry's List", class: "h-10" %>
      <% end %>

      <% if authenticated? %>
        <%# Logged-in nav %>
        <div class="flex items-center gap-6">
          <div class="flex gap-4">
            <%= link_to "Feed", root_path,
                class: "text-sm font-medium #{current_page?(root_path) ? 'text-bridge' : 'text-earth hover:text-bridge'}" %>
            <%= link_to "Chat", chat_path,
                class: "text-sm font-medium #{current_page?(chat_path) ? 'text-bridge' : 'text-earth hover:text-bridge'}" %>
            <%= link_to "Blog", posts_path,
                class: "text-sm font-medium #{current_page?(posts_path) ? 'text-bridge' : 'text-earth hover:text-bridge'}" %>
            <%= link_to "Team", team_path,
                class: "text-sm font-medium #{current_page?(team_path) ? 'text-bridge' : 'text-earth hover:text-bridge'}" %>
          </div>

          <%# User menu %>
          <div class="relative" data-controller="dropdown">
            <button data-action="click->dropdown#toggle" class="flex items-center gap-2">
              <div class="w-8 h-8 bg-bridge text-white rounded-full flex items-center justify-center text-sm font-medium">
                <%= Current.user.name.first.upcase %>
              </div>
            </button>
            <%# Dropdown menu... %>
          </div>
        </div>
      <% else %>
        <%# Logged-out nav %>
        <div class="flex items-center gap-4">
          <%= link_to "Sign In", new_session_path, class: "text-sm text-earth hover:text-bridge" %>
          <%= link_to "Join", new_registration_path,
              class: "text-sm bg-bridge text-white px-4 py-2 rounded-lg hover:bg-bridge/90" %>
        </div>
      <% end %>
    </div>
  </div>
</nav>
```

### 4.5 Update Footer

**File:** `app/views/layouts/_footer.html.erb`

Add Blog link:

```erb
<footer class="bg-earth-dark text-white py-12">
  <div class="max-w-6xl mx-auto px-4 sm:px-6">
    <div class="grid grid-cols-2 md:grid-cols-4 gap-8">
      <div>
        <h3 class="font-semibold mb-3">Garry's List</h3>
        <ul class="space-y-2 text-sm text-gray-300">
          <li><%= link_to "About", about_path, class: "hover:text-white" %></li>
          <li><%= link_to "Team", team_path, class: "hover:text-white" %></li>
          <li><%= link_to "Blog", posts_path, class: "hover:text-white" %></li>
        </ul>
      </div>
      <%# ... other footer columns %>
    </div>
  </div>
</footer>
```

---

## Phase 5: Feed Item Partials

### 5.1 Feed Item Router

**File:** `app/views/feeds/_feed_item.html.erb`

```erb
<% case item[:type] %>
<% when "explainer" %>
  <%= render "feeds/explainer", item: item %>
<% when "blog_post" %>
  <%= render "feeds/blog_post_card", item: item %>
<% end %>
```

### 5.2 Explainer Partial

**File:** `app/views/feeds/_explainer.html.erb`

```erb
<article class="bg-white rounded-xl shadow-sm overflow-hidden">
  <%# Headline %>
  <div class="p-6 pb-4">
    <h2 class="text-lg font-semibold text-earth-dark mb-3">
      <%= item[:headline] %>
    </h2>

    <%# Explainer content %>
    <div class="prose prose-sm text-earth">
      <%= raw item[:explainer_html] %>
    </div>
  </div>

  <%# Tweet Embed %>
  <% if item[:tweet_embed].present? %>
    <div class="px-6 pb-4">
      <%= render "feeds/tweet_embed", tweet: item[:tweet_embed] %>
    </div>
  <% end %>

  <%# Article Preview %>
  <% if item[:article_preview].present? %>
    <div class="px-6 pb-4">
      <%= render "feeds/article_preview", article: item[:article_preview] %>
    </div>
  <% end %>

  <%# Call to Action %>
  <% if item[:call_to_action].present? %>
    <div class="px-6 pb-6">
      <%= render "feeds/call_to_action", cta: item[:call_to_action] %>
    </div>
  <% end %>

  <%# Tags %>
  <% if item[:relevance_tags].present? %>
    <div class="px-6 pb-4 flex gap-2">
      <% item[:relevance_tags].each do |tag| %>
        <span class="text-xs bg-fog text-hills px-2 py-1 rounded-full">
          <%= tag %>
        </span>
      <% end %>
    </div>
  <% end %>
</article>
```

### 5.3 Tweet Embed Partial

**File:** `app/views/feeds/_tweet_embed.html.erb`

```erb
<a href="<%= tweet[:url] %>" target="_blank" rel="noopener"
   class="block bg-fog rounded-lg p-4 hover:bg-gray-100 transition-colors">
  <div class="flex items-start gap-3">
    <%# Author %>
    <div class="flex-shrink-0">
      <div class="w-10 h-10 bg-bridge text-white rounded-full flex items-center justify-center font-medium">
        <%= tweet[:author_name]&.first&.upcase || "?" %>
      </div>
    </div>

    <div class="flex-1 min-w-0">
      <%# Header %>
      <div class="flex items-center gap-2 mb-1">
        <span class="font-semibold text-earth-dark truncate"><%= tweet[:author_name] %></span>
        <span class="text-hills text-sm">@<%= tweet[:author_username] %></span>
        <span class="text-hills text-sm">·</span>
        <span class="text-hills text-sm"><%= time_ago_in_words(Time.parse(tweet[:created_at])) %></span>
      </div>

      <%# Tweet text %>
      <p class="text-earth text-sm whitespace-pre-wrap"><%= tweet[:text] %></p>

      <%# Metrics %>
      <% if tweet[:metrics].present? %>
        <div class="flex gap-4 mt-2 text-xs text-hills">
          <span>❤️ <%= number_with_delimiter(tweet[:metrics][:likes]) %></span>
          <span>🔁 <%= number_with_delimiter(tweet[:metrics][:retweets]) %></span>
        </div>
      <% end %>
    </div>

    <%# X logo %>
    <div class="flex-shrink-0 text-hills">
      <svg class="w-5 h-5" viewBox="0 0 24 24" fill="currentColor">
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>
      </svg>
    </div>
  </div>
</a>
```

### 5.4 Article Preview Partial

**File:** `app/views/feeds/_article_preview.html.erb`

```erb
<a href="<%= article[:url] %>" target="_blank" rel="noopener"
   class="block border border-gray-200 rounded-lg overflow-hidden hover:border-gray-300 transition-colors">
  <div class="flex">
    <% if article[:image_url].present? %>
      <div class="flex-shrink-0 w-32 h-24">
        <%= image_tag article[:image_url], class: "w-full h-full object-cover", alt: "" %>
      </div>
    <% end %>

    <div class="flex-1 p-3">
      <p class="text-xs text-hills mb-1"><%= article[:source_name] %></p>
      <p class="text-sm font-medium text-earth-dark line-clamp-2"><%= article[:title] %></p>
    </div>
  </div>
</a>
```

### 5.5 Call to Action Partial

**File:** `app/views/feeds/_call_to_action.html.erb`

```erb
<div class="bg-rose-50 border-l-4 border-rose-700 rounded-r-lg p-4">
  <div class="flex items-start gap-3">
    <%# Icon %>
    <div class="flex-shrink-0 text-rose-700">
      <% case cta[:type] %>
      <% when "email" %>
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/>
        </svg>
      <% when "attend" %>
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z"/>
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 11a3 3 0 11-6 0 3 3 0 016 0z"/>
        </svg>
      <% when "sign" %>
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/>
        </svg>
      <% else %>
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/>
        </svg>
      <% end %>
    </div>

    <div class="flex-1">
      <p class="font-semibold text-rose-900">
        <%= cta[:action] %>
      </p>

      <% if cta[:target].present? %>
        <p class="text-sm text-rose-800 mt-1">
          → <%= cta[:target] %>
        </p>
      <% end %>

      <% if cta[:deadline].present? %>
        <p class="text-sm text-rose-600 mt-1">
          ⏰ <%= cta[:deadline] %>
        </p>
      <% end %>

      <% if cta[:url].present? %>
        <a href="<%= cta[:url] %>" target="_blank" rel="noopener"
           class="inline-block mt-3 bg-rose-700 text-white text-sm font-medium px-4 py-2 rounded-lg hover:bg-rose-800 transition-colors">
          Do it now →
        </a>
      <% end %>
    </div>
  </div>
</div>
```

### 5.6 Blog Post Card Partial

**File:** `app/views/feeds/_blog_post_card.html.erb`

```erb
<article class="bg-white rounded-xl shadow-sm overflow-hidden">
  <% post = item[:post] %>
  <% return unless post %>

  <%= link_to post_path(post), class: "block hover:bg-gray-50 transition-colors" do %>
    <div class="flex">
      <% if post.cover_image.attached? %>
        <div class="flex-shrink-0 w-48 h-32">
          <%= image_tag post.cover_image, class: "w-full h-full object-cover", alt: "" %>
        </div>
      <% end %>

      <div class="flex-1 p-6">
        <div class="flex items-center gap-2 mb-2">
          <span class="text-xs bg-bridge/10 text-bridge px-2 py-1 rounded-full font-medium">
            Garry's List
          </span>
          <span class="text-xs text-hills">
            <%= post.published_at.strftime("%B %d, %Y") %>
          </span>
        </div>

        <h2 class="text-lg font-semibold text-earth-dark mb-2">
          <%= item[:headline] || post.title %>
        </h2>

        <p class="text-sm text-earth line-clamp-2">
          <%= item[:excerpt] || truncate(strip_tags(post.content.to_plain_text), length: 150) %>
        </p>
      </div>
    </div>
  <% end %>
</article>
```

---

## Phase 6: Background Jobs

### 6.1 Default Feed Refresh Job

**File:** `app/jobs/refresh_default_feed_job.rb`

```ruby
class RefreshDefaultFeedJob < ApplicationJob
  queue_as :default

  # Run every 4 hours
  def perform
    DefaultFeedService.refresh!
    Rails.logger.info "[Feed] Default feed refreshed"
  end
end
```

### 6.2 Schedule with Solid Queue

**File:** `config/recurring.yml`

```yaml
default_feed_refresh:
  class: RefreshDefaultFeedJob
  schedule: every 4 hours
```

---

## Phase 7: Testing

### 7.1 Service Tests

**File:** `test/services/feed_generator_agent_test.rb`

```ruby
require "test_helper"

class FeedGeneratorAgentTest < ActiveSupport::TestCase
  test "generates default feed without user" do
    feed = FeedGeneratorAgent.generate_default

    assert feed[:feed_items].is_a?(Array)
    assert feed[:feed_items].all? { |item| item[:type].in?(%w[explainer blog_post]) }
  end

  test "generates personalized feed for user with profile" do
    user = users(:verified_with_profile)
    feed = FeedGeneratorAgent.new(user).generate

    assert feed[:feed_items].is_a?(Array)
    # Personalized feeds should reference user context
  end

  test "extracts call to action from tweet" do
    # Test CTA extraction logic
  end
end
```

### 7.2 Eval Cases

**File:** `test/evals/cases/feed_generation/`

Add eval cases for:
- Skip criteria (trivial tweets skipped)
- CTA extraction accuracy
- Personalization quality
- Tone (no formulaic intros)

---

## Migration Checklist

### Database Migrations
- [ ] Add feed fields to content_bundles
- [ ] Run backfill task for existing content

### New Files
- [ ] `app/services/feed_generator_agent.rb`
- [ ] `app/services/explainer_prompt_builder.rb`
- [ ] `app/services/user_feed_service.rb`
- [ ] `app/services/default_feed_service.rb`
- [ ] `app/services/feed_tools/*.rb` (4 files)
- [ ] `app/views/pages/feed.html.erb`
- [ ] `app/views/feeds/_*.html.erb` (6 partials)
- [ ] `app/jobs/refresh_default_feed_job.rb`

### Modified Files
- [ ] `app/services/content_bundle_builder.rb` (always create bundles)
- [ ] `app/controllers/pages_controller.rb` (route to feed vs home)
- [ ] `app/views/pages/home.html.erb` (replace blog with feed)
- [ ] `app/views/layouts/_navbar.html.erb` (new nav for logged-in)
- [ ] `app/views/layouts/_footer.html.erb` (add blog link)
- [ ] `app/jobs/publication_sync_job.rb` (create bundles for articles)

### Configuration
- [ ] Add Haiku model to credentials/config
- [ ] Configure recurring job schedule

---

## Rollout Plan

1. **Phase 1-2**: Backend infrastructure (bundles, agent, tools)
2. **Phase 3**: Feed services with caching
3. **Phase 4**: UI changes (behind feature flag initially)
4. **Phase 5**: Partials and styling
5. **Phase 6**: Background jobs
6. **Phase 7**: Testing and evals
7. **Launch**: Remove feature flag, monitor

---

## Success Metrics

- Feed generation time < 3s (Haiku is fast)
- Cache hit rate > 90%
- User engagement: clicks on CTAs, time on feed
- Content coverage: % of Garry tweets with explainers
- Skip rate: % of tweets correctly skipped
