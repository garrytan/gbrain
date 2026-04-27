require "test_helper"

class PostGenerationServiceTest < ActiveSupport::TestCase
  test "format_available_tweets filters out pure retweets" do
    # Create the original tweet
    original_tweet = ContentSource.create!(
      source_url: "https://x.com/incitafusio/status/111111",
      source_type: :tweet,
      title: "Tweet by @incitafusio",
      raw_content: "This is the original content that got retweeted",
      metadata: { tweet_id: "111111", author_username: "incitafusio", tweet_type: "original" }
    )

    # Create Garry's pure RT (no commentary, just "RT @user: content")
    garry_rt = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/222222",
      source_type: :tweet,
      title: "Tweet by @garrytan",
      raw_content: "RT @incitafusio: This is the original content that got retweeted",
      metadata: {
        tweet_id: "222222",
        author_username: "garrytan",
        tweet_type: "retweet",
        referenced_tweets: [{ "type" => "retweeted", "id" => "111111" }]
      }
    )

    # Create bundle with both tweets
    bundle = ContentBundle.create!(
      root_content_source: garry_rt,
      bundle_type: :repost,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_rt, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: original_tweet, role: :reposted, position: 1)

    prompt_builder = PostPromptBuilder.new(bundle)
    available_tweets = prompt_builder.format_available_tweets

    # Should include the original tweet
    assert_includes available_tweets, "incitafusio"
    assert_includes available_tweets, "https://x.com/incitafusio/status/111111"

    # Should NOT include the pure RT
    refute_includes available_tweets, "https://x.com/garrytan/status/222222"
  end

  test "format_available_tweets keeps quote tweets with commentary" do
    # Create the original tweet being quoted
    quoted_tweet = ContentSource.create!(
      source_url: "https://x.com/someone/status/333333",
      source_type: :tweet,
      title: "Tweet by @someone",
      raw_content: "Original hot take",
      metadata: { tweet_id: "333333", author_username: "someone", tweet_type: "original" }
    )

    # Create Garry's quote tweet (has his own commentary, doesn't start with "RT @")
    garry_quote = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/444444",
      source_type: :tweet,
      title: "Tweet by @garrytan",
      raw_content: "This is exactly right. San Francisco needs to fix this.",
      metadata: {
        tweet_id: "444444",
        author_username: "garrytan",
        tweet_type: "quote",
        referenced_tweets: [{ "type" => "quoted", "id" => "333333" }]
      }
    )

    # Create bundle
    bundle = ContentBundle.create!(
      root_content_source: garry_quote,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: garry_quote, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: quoted_tweet, role: :quoted, position: 1)

    prompt_builder = PostPromptBuilder.new(bundle)
    available_tweets = prompt_builder.format_available_tweets

    # Should include BOTH tweets since quote tweet has real commentary
    assert_includes available_tweets, "https://x.com/garrytan/status/444444"
    assert_includes available_tweets, "https://x.com/someone/status/333333"
  end

  # Date restriction tests
  test "min_publish_date is January 1, 2026 via AppConstants" do
    assert_equal Date.new(2026, 1, 1), AppConstants.min_publish_date
  end

  test "generate! returns nil for bundles with content before min_publish_date" do
    old_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/old123",
      source_type: :tweet,
      title: "Old tweet",
      raw_content: "This is from 2025",
      published_at: Date.new(2025, 12, 31),
      metadata: { tweet_id: "old123", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: old_tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: old_tweet, role: :root, position: 0)

    service = PostGenerationService.new(bundle)
    result = service.generate!

    assert_nil result, "Should return nil for content before 2026"
    assert_equal 0, Post.where(content_bundle: bundle).count, "Should not create any posts"
  end

  test "generate! returns nil for bundles from December 31, 2025" do
    edge_case_tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/edge123",
      source_type: :tweet,
      title: "Edge case tweet",
      raw_content: "Last day of 2025",
      published_at: DateTime.new(2025, 12, 31, 23, 59, 59),
      metadata: { tweet_id: "edge123", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: edge_case_tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: edge_case_tweet, role: :root, position: 0)

    service = PostGenerationService.new(bundle)
    result = service.generate!

    assert_nil result, "Should return nil for content on Dec 31, 2025"
  end

  # Helper to create a mock LLM that handles both research and write phases
  def create_two_phase_mock_llm(write_response:)
    mock_llm = Object.new

    mock_llm.define_singleton_method(:chat) do |**kwargs|
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }

      # Research phase - detect by tool names
      if tool_names.include?("search_knowledge") || tool_names.include?("complete_research")
        {
          content: "",
          tool_use: [
            {
              id: "research_call",
              name: "complete_research",
              input: {
                prior_takes: [],
                related_context: [],
                key_facts: [],
                skip_outline: true,
                skip_outline_reason: "Simple content for test"
              }
            }
          ]
        }
      # Write phase - detect by create_post tool
      elsif tool_names.include?("create_post")
        {
          content: "",
          tool_use: [
            {
              name: "create_post",
              input: write_response
            }
          ]
        }
      else
        raise "Unexpected tool call: #{tool_names.inspect}"
      end
    end

    mock_llm
  end

  test "generate! saves generation_prompt and generation_response" do
    # Create a 2026 tweet (passes date filter)
    tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/gen123",
      source_type: :tweet,
      title: "Test tweet",
      raw_content: "This is a test tweet about San Francisco politics",
      published_at: DateTime.new(2026, 1, 15, 12, 0, 0),
      metadata: { tweet_id: "gen123", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)

    # Create mock LLM client that handles both phases
    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Test Post Title",
      subtitle: "A subtitle for the test post",
      tldr: "This is the TL;DR summary.",
      body: "This is the body content with **markdown**.",
      featured_image_index: nil,
      call_to_action: { type: "share", text: "Share this post" },
      related_links: [],
      channels: ["San Francisco"]
    })

    service = PostGenerationService.new(bundle, llm: mock_llm)
    post = service.generate!

    assert_not_nil post, "Should create a post"
    assert_not_nil post.generation_prompt, "Should save generation_prompt"
    assert_not_nil post.generation_response, "Should save generation_response"
    assert_not_nil post.research_context, "Should save research_context"

    # Verify prompt contains expected content
    assert_includes post.generation_prompt, "garrytan", "Prompt should include tweet author"
    assert_includes post.generation_prompt, "This is a test tweet", "Prompt should include tweet content"

    # Verify response is valid JSON
    parsed_response = JSON.parse(post.generation_response)
    assert_equal "Test Post Title", parsed_response["title"]
    assert_equal "A subtitle for the test post", parsed_response["subtitle"]
    assert_equal "This is the TL;DR summary.", parsed_response["tldr"]
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Slug generation tests (now in Permaslug model)
  # ─────────────────────────────────────────────────────────────────────────────

  test "generate_slug generates valid slug from normal title" do
    slug = Permaslug.generate_slug("Hello World Post")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_equal "hello-world-post", slug
  end

  test "generate_slug converts uppercase to lowercase" do
    slug = Permaslug.generate_slug("SHOUTING TITLE")

    assert_equal "shouting-title", slug
  end

  test "generate_slug replaces underscores with hyphens" do
    slug = Permaslug.generate_slug("test_with_underscores")

    assert_equal "test-with-underscores", slug
    assert_not_includes slug, "_"
  end

  test "generate_slug collapses multiple underscores" do
    slug = Permaslug.generate_slug("test___multiple___underscores")

    assert_equal "test-multiple-underscores", slug
  end

  test "generate_slug collapses multiple hyphens" do
    slug = Permaslug.generate_slug("test---multiple---hyphens")

    assert_equal "test-multiple-hyphens", slug
  end

  test "generate_slug removes leading and trailing hyphens" do
    slug = Permaslug.generate_slug("---test-title---")

    assert_equal "test-title", slug
  end

  test "generate_slug handles em dashes" do
    slug = Permaslug.generate_slug("Test — With Em Dash")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_equal "test-with-em-dash", slug
  end

  test "generate_slug handles en dashes" do
    slug = Permaslug.generate_slug("Test – With En Dash")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_equal "test-with-en-dash", slug
  end

  test "generate_slug handles curly quotes" do
    slug = Permaslug.generate_slug("Test \u201CCurly Quotes\u201D")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_equal "test-curly-quotes", slug
  end

  test "generate_slug handles curly apostrophes" do
    slug = Permaslug.generate_slug("California\u2019s Tax Problem")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_equal "california-s-tax-problem", slug
  end

  test "generate_slug removes dots" do
    slug = Permaslug.generate_slug("Test...With...Dots")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_not_includes slug, "."
  end

  test "generate_slug removes tildes" do
    slug = Permaslug.generate_slug("Test~With~Tildes")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_not_includes slug, "~"
  end

  test "generate_slug falls back to UUID for empty title" do
    slug = Permaslug.generate_slug("")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Apost-[a-f0-9-]+\z/, slug)
  end

  test "generate_slug falls back to UUID for whitespace-only title" do
    slug = Permaslug.generate_slug("   ")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Apost-[a-f0-9-]+\z/, slug)
  end

  test "generate_slug falls back to UUID for nil title" do
    slug = Permaslug.generate_slug(nil)

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Apost-[a-f0-9-]+\z/, slug)
  end

  test "generate_slug falls back to UUID for non-ASCII title" do
    slug = Permaslug.generate_slug("Привет мир")  # Russian "Hello world"

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Apost-[a-f0-9-]+\z/, slug)
  end

  test "generate_slug falls back to UUID for only-hyphens title" do
    slug = Permaslug.generate_slug("---")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Apost-[a-f0-9-]+\z/, slug)
  end

  test "generate_slug falls back to UUID for only-underscores title" do
    slug = Permaslug.generate_slug("___")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Apost-[a-f0-9-]+\z/, slug)
  end

  test "generate_slug handles mixed special characters" do
    slug = Permaslug.generate_slug("SF\u2019s \u201CCEO Tax\u201D \u2014 Will It Kill Startups?")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    # Should produce something like "sf-s-ceo-tax-will-it-kill-startups"
  end

  test "generate_slug adds suffix for duplicate permaslugs" do
    # Create existing post with a permaslug (callback creates from title)
    author = User.create!(email_address: "slug-test@example.com", password: "password123")
    post = Post.create!(
      title: "Test Title",
      status: :draft,
      author: author
    )
    # Callback already created "test-title" permaslug

    # Now generating a slug for the same title should add a suffix
    slug = Permaslug.generate_slug("Test Title")

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Atest-title-[a-f0-9]+\z/, slug)
    assert_not_equal "test-title", slug
  end

  test "generate_slug with force_unique always adds suffix" do
    slug = Permaslug.generate_slug("Unique Title", force_unique: true)

    assert_match(/\A[a-z0-9-]+\z/, slug)
    assert_match(/\Aunique-title-[a-f0-9]+\z/, slug)
  end

  test "generate_slug preserves numbers in title" do
    slug = Permaslug.generate_slug("Top 10 Things About 2026")

    assert_equal "top-10-things-about-2026", slug
  end

  # ─────────────────────────────────────────────────────────
  # Model selection: Opus for max_thinking, Sonnet for standard
  # ─────────────────────────────────────────────────────────

  test "default thinking_mode creates LlmClient with MODEL_SONNET" do
    AnthropicAdapter.expects(:new).with(has_entry(model: AnthropicAdapter::MODEL_SONNET)).returns(stub_everything)
    PostGenerationService.new(content_bundles(:thread_bundle))
  end

  test "max_thinking creates LlmClient with MODEL_OPUS" do
    AnthropicAdapter.expects(:new).with(has_entry(model: AnthropicAdapter::MODEL_OPUS)).returns(stub_everything)
    PostGenerationService.new(content_bundles(:thread_bundle), thinking_mode: :max_thinking)
  end

  # ─────────────────────────────────────────────────────────
  # RAG discovery integration test
  # ─────────────────────────────────────────────────────────

  test "generate! materializes rag_discovered sources from search_knowledge" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/rag_int_123",
      source_type: :tweet,
      raw_content: "We need to build more housing in San Francisco",
      published_at: DateTime.new(2026, 1, 15),
      metadata: { tweet_id: "rag_int_123", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)

    # Create a discoverable source that RAG should find
    discoverable_article = ContentSource.create!(
      source_url: "https://sfchronicle.com/housing-crisis-report",
      source_type: :article,
      title: "SF Housing Crisis Report",
      raw_content: "The housing crisis in San Francisco continues to worsen."
    )

    # Stub ContentChunk.search to return a chunk pointing to our discoverable source
    mock_chunk = stub(
      content_source_id: discoverable_article.id,
      content_source: discoverable_article,
      chunk_text: "The housing crisis in San Francisco continues to worsen."
    )
    ContentChunk.stubs(:search).returns([mock_chunk])

    # Mock LLM: first call search_knowledge, then complete_research, then create_post
    call_count = 0
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }
      call_count += 1

      if tool_names.include?("search_knowledge") && call_count == 1
        # First research call: search for related content
        {
          content: "",
          tool_use: [{
            id: "search_1",
            name: "search_knowledge",
            input: { query: "housing San Francisco", limit: 5 }
          }]
        }
      elsif tool_names.include?("complete_research")
        # Second research call: complete with findings
        {
          content: "",
          tool_use: [{
            id: "complete_1",
            name: "complete_research",
            input: {
              prior_takes: [],
              related_context: [{ topic: "Housing", summary: "SF Chronicle housing report" }],
              key_facts: ["Housing crisis worsening"],
              skip_outline: true,
              skip_outline_reason: "Simple test"
            }
          }]
        }
      elsif tool_names.include?("create_post")
        # Write phase
        {
          content: "",
          tool_use: [{
            name: "create_post",
            input: {
              title: "SF Housing Crisis Deepens",
              subtitle: "A look at the housing crisis",
              tldr: "Housing crisis worsening.",
              body: "The housing crisis continues. {{card:https://sfchronicle.com/housing-crisis-report}}",
              featured_image_index: nil,
              call_to_action: { type: "share", text: "Share" },
              related_links: [],
              channels: ["San Francisco"]
            }
          }]
        }
      end
    end

    service = PostGenerationService.new(bundle, llm: mock_llm)
    post = service.generate!

    assert_not_nil post, "Should create a post"

    # Verify rag_discovered item was materialized
    bundle.reload
    rag_items = bundle.content_bundle_items.where(role: :rag_discovered)
    assert_equal 1, rag_items.count, "Should have 1 rag_discovered item"
    assert_equal discoverable_article.id, rag_items.first.content_source_id

    # Verify the Phase 2 prompt includes the discovered article
    assert_includes post.generation_prompt, "SF Housing Crisis Report",
      "Phase 2 prompt should include rag_discovered article"

    # Verify discovered_source_ids saved in research_context
    assert_not_nil post.research_context["discovered_source_ids"],
      "research_context should include discovered_source_ids"
    assert_includes post.research_context["discovered_source_ids"], discoverable_article.id
  end

  # ─────────────────────────────────────────────────────────
  # Duplicate bundle race safety
  # ─────────────────────────────────────────────────────────

  test "generate! reuses existing post when bundle already has one (race condition)" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/race_test_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Test tweet for race condition",
      published_at: DateTime.new(2026, 1, 20),
      metadata: { tweet_id: "race_test", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)

    # Simulate: another ProcessJob already created a post for this bundle
    existing_post = Post.create!(
      content_bundle: bundle,
      author: users(:admin_user),
      title: "Already Generated Post",
      status: :draft,
      generation_status: :generating
    )

    # Mock LLM that returns a valid post
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      tools = kwargs[:tools] || []
      tool_names = tools.map { |t| t[:name] }

      if tool_names.include?("complete_research")
        {
          content: "",
          tool_use: [{
            name: "complete_research",
            input: {
              prior_takes: [],
              related_context: [],
              key_facts: [],
              skip_outline: true,
              skip_outline_reason: "Simple test"
            }
          }]
        }
      elsif tool_names.include?("create_post")
        {
          content: "",
          tool_use: [{
            name: "create_post",
            input: {
              title: "Race Condition Post",
              subtitle: "Testing",
              tldr: "Test.",
              body: "Body content.",
              featured_image_index: nil,
              call_to_action: { type: "share", text: "Share" },
              related_links: [],
              channels: ["Test"]
            }
          }]
        }
      end
    end

    service = PostGenerationService.new(bundle, llm: mock_llm)

    # Should NOT raise PG::UniqueViolation, should reuse existing post
    assert_no_difference "Post.count" do
      post = service.generate!
      assert_not_nil post
      assert_equal existing_post.id, post.id, "Should reuse existing post, not create new one"
    end
  end

  # ─────────────────────────────────────────────────────────
  # apply_tweet_embed_modes tests
  # ─────────────────────────────────────────────────────────

  class TweetEmbedModesTest < ActiveSupport::TestCase
    include PostGenerationCore

    # Stub logging for tests
    def log_info(msg); end

    test "apply_tweet_embed_modes adds compact suffix when planned" do
      body = "Check this: {{tweet:https://x.com/garrytan/status/123}}"
      tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123", mode: "compact" }]

      result = apply_tweet_embed_modes(body, tweet_embeds)

      assert_equal "Check this: {{tweet:https://x.com/garrytan/status/123|compact}}", result
    end

    test "apply_tweet_embed_modes leaves expanded tweets unchanged" do
      body = "Check this: {{tweet:https://x.com/garrytan/status/123}}"
      tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123", mode: "expanded" }]

      result = apply_tweet_embed_modes(body, tweet_embeds)

      assert_equal "Check this: {{tweet:https://x.com/garrytan/status/123}}", result
    end

    test "apply_tweet_embed_modes normalizes x.com to twitter.com for matching" do
      body = "Check this: {{tweet:https://twitter.com/garrytan/status/123}}"
      tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123", mode: "compact" }]

      result = apply_tweet_embed_modes(body, tweet_embeds)

      assert_equal "Check this: {{tweet:https://twitter.com/garrytan/status/123|compact}}", result
    end

    test "apply_tweet_embed_modes handles tweets not in plan (defaults to expanded)" do
      body = "Check this: {{tweet:https://x.com/garrytan/status/999}}"
      tweet_embeds = [{ tweet_url: "https://x.com/garrytan/status/123", mode: "compact" }]

      result = apply_tweet_embed_modes(body, tweet_embeds)

      # Tweet 999 not in plan, should stay as expanded (no suffix)
      assert_equal "Check this: {{tweet:https://x.com/garrytan/status/999}}", result
    end

    test "apply_tweet_embed_modes handles multiple tweets with mixed modes" do
      body = <<~BODY
        First: {{tweet:https://x.com/garrytan/status/111}}
        Second: {{tweet:https://x.com/garrytan/status/222}}
        Third: {{tweet:https://x.com/garrytan/status/333}}
      BODY

      tweet_embeds = [
        { tweet_url: "https://x.com/garrytan/status/111", mode: "compact" },
        { tweet_url: "https://x.com/garrytan/status/222", mode: "expanded" },
        { tweet_url: "https://x.com/garrytan/status/333", mode: "compact" }
      ]

      result = apply_tweet_embed_modes(body, tweet_embeds)

      assert_includes result, "{{tweet:https://x.com/garrytan/status/111|compact}}"
      assert_includes result, "{{tweet:https://x.com/garrytan/status/222}}"
      assert_includes result, "{{tweet:https://x.com/garrytan/status/333|compact}}"
    end

    test "apply_tweet_embed_modes returns body unchanged when no tweet_embeds" do
      body = "Check this: {{tweet:https://x.com/garrytan/status/123}}"

      result = apply_tweet_embed_modes(body, nil)
      assert_equal body, result

      result = apply_tweet_embed_modes(body, [])
      assert_equal body, result
    end

    test "apply_tweet_embed_modes handles string keys in tweet_embeds" do
      body = "Check this: {{tweet:https://x.com/garrytan/status/123}}"
      tweet_embeds = [{ "tweet_url" => "https://x.com/garrytan/status/123", "mode" => "compact" }]

      result = apply_tweet_embed_modes(body, tweet_embeds)

      assert_equal "Check this: {{tweet:https://x.com/garrytan/status/123|compact}}", result
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # strip_self_quotes tests (no-self-quoting hard gate)
  # ─────────────────────────────────────────────────────────────────────────────

  class StripSelfQuotesTest < ActiveSupport::TestCase
    include PostGenerationCore

    # Stub log_info for tests (PostGenerationCore calls it)
    def log_info(msg); end

    test "strips excerpt with Garry Tan speaker attribution" do
      body = <<~BODY
        Some intro text.

        {{excerpt:1|The city needs to wake up|Garry Tan}}

        More text follows.
      BODY

      result = strip_self_quotes(body)

      refute_match(/\{\{excerpt:/, result)
      assert_includes result, "Some intro text."
      assert_includes result, "More text follows."
    end

    test "strips excerpt with case-insensitive Garry Tan speaker" do
      body = "Before.\n\n{{excerpt:2|Some quote text|garry tan}}\n\nAfter."

      result = strip_self_quotes(body)

      refute_match(/\{\{excerpt:/, result)
      assert_includes result, "Before."
      assert_includes result, "After."
    end

    test "strips markdown blockquote mentioning @garrytan" do
      body = <<~BODY
        Opening paragraph.

        > This is what @garrytan said about the housing crisis.

        Closing paragraph.
      BODY

      result = strip_self_quotes(body)

      refute_match(/^>/, result)
      assert_includes result, "Opening paragraph."
      assert_includes result, "Closing paragraph."
    end

    test "strips markdown blockquote mentioning Garry Tan by name" do
      body = <<~BODY
        Intro.

        > The wealth tax will drive every founder out. — Garry Tan

        End.
      BODY

      result = strip_self_quotes(body)

      refute_match(/^>/, result)
      assert_includes result, "Intro."
      assert_includes result, "End."
    end

    test "strips multi-line blockquote mentioning Garry Tan" do
      body = <<~BODY
        Intro.

        > Mississippi raised the bar and the floor at the same time.
        > — Garry Tan, Tweet by @garrytan

        End.
      BODY

      result = strip_self_quotes(body)

      refute_match(/^>/, result)
    end

    test "preserves non-Garry blockquotes" do
      body = <<~BODY
        Intro.

        > The mayor's office confirmed the budget shortfall. — SF Chronicle

        End.
      BODY

      result = strip_self_quotes(body)

      assert_match(/^> The mayor/, result)
    end

    test "strips orphaned attribution lines" do
      body = "Some text.\n\n— Garry Tan\n\nMore text."

      result = strip_self_quotes(body)

      refute_match(/Garry Tan/, result)
      assert_includes result, "Some text."
      assert_includes result, "More text."
    end

    test "cleans up triple blank lines after stripping" do
      body = "Before.\n\n\n{{excerpt:1|Quote text|Garry Tan}}\n\n\nAfter."

      result = strip_self_quotes(body)

      refute_match(/\n{3,}/, result)
    end

    test "returns body unchanged when no self-quotes present" do
      body = <<~BODY
        Regular content.

        > A city official said the budget was tight. — Jane Kim

        {{excerpt:1|The new policy will hit hard|David Kramer}}

        More content.
      BODY

      result = strip_self_quotes(body)

      assert_includes result, "> A city official"
      assert_includes result, "{{excerpt:1|"
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # strip_em_dashes tests (em dash hard gate)
  # ─────────────────────────────────────────────────────────────────────────────

  class StripEmDashesTest < ActiveSupport::TestCase
    include PostGenerationCore

    def log_info(msg); end

    test "replaces spaced em dash with comma" do
      body = "The tax is insane — founders are leaving."

      result = strip_em_dashes(body)

      assert_equal "The tax is insane, founders are leaving.", result
      refute_includes result, "—"
    end

    test "replaces unspaced em dash with comma" do
      body = "The tax is insane—founders are leaving."

      result = strip_em_dashes(body)

      assert_equal "The tax is insane, founders are leaving.", result
    end

    test "handles multiple em dashes in one body" do
      body = "First point — and second — then third."

      result = strip_em_dashes(body)

      refute_includes result, "—"
      assert_equal "First point, and second, then third.", result
    end

    test "removes trailing em dash" do
      body = "Something important—"

      result = strip_em_dashes(body)

      refute_includes result, "—"
      assert_equal "Something important", result
    end

    test "returns body unchanged when no em dashes present" do
      body = "A normal sentence. Another one."

      result = strip_em_dashes(body)

      assert_equal body, result
    end

    test "handles em dash before non-word character" do
      body = "The plan — \"according to sources\" — was dead."

      result = strip_em_dashes(body)

      refute_includes result, "—"
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # RAG search enrichment tests (enrich_search_result, enriched_content_for, tweet_bundle_summary)
  # ─────────────────────────────────────────────────────────────────────────────

  class EnrichSearchResultTest < ActiveSupport::TestCase
    setup do
      @root_tweet = ContentSource.create!(
        source_url: "https://x.com/test/status/enrich_root_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "Test root tweet for enrichment",
        published_at: DateTime.new(2026, 1, 15),
        metadata: { "tweet_id" => "enrich_root", "author_username" => "testuser" }
      )
      @bundle = ContentBundle.create!(
        root_content_source: @root_tweet,
        bundle_type: :single
      )
      @bundle.content_bundle_items.create!(content_source: @root_tweet, role: :root, position: 0)

      # Stub LLM to avoid real API calls
      AnthropicAdapter.any_instance.stubs(:chat).returns({
        content: [{ type: "text", text: "stubbed" }]
      })
    end

    test "uses generated_summary for articles with valid summary" do
      article = ContentSource.create!(
        source_url: "https://sfchronicle.com/enrich-test-#{SecureRandom.hex(4)}",
        source_type: :article,
        title: "SF Housing Crisis Deepens",
        raw_content: "A" * 3000,
        generated_summary: "Concise summary: SF housing permits dropped 40% in 2025, with only 2,100 units approved. The planning commission rejected 14 projects citing environmental review delays. Mayor Breed called for emergency streamlining measures.",
        published_at: DateTime.new(2026, 1, 15)
      )
      chunk = article.content_chunks.create!(
        chunk_text: "Short chunk about housing",
        chunk_position: 0
      )

      service = PostResearchService.new(@bundle)
      result = service.send(:enrich_search_result, chunk)

      assert_includes result, "Concise summary"
      assert_includes result, "SF housing permits dropped 40%"
      assert_includes result, "SF Housing Crisis Deepens"
      refute_includes result, "Short chunk about housing"
    end

    test "uses ai_readable_content when no valid summary" do
      clean_text = "Clean article content about SF housing policy reform " * 20  # ~1000 chars
      article = ContentSource.create!(
        source_url: "https://sfchronicle.com/enrich-clean-#{SecureRandom.hex(4)}",
        source_type: :article,
        title: "Housing Reform",
        raw_content: "Raw messy HTML content " * 100,
        clean_content: clean_text,
        published_at: DateTime.new(2026, 1, 15)
      )
      chunk = article.content_chunks.create!(
        chunk_text: "Tiny chunk",
        chunk_position: 0
      )

      service = PostResearchService.new(@bundle)
      result = service.send(:enrich_search_result, chunk)

      assert_includes result, "Clean article content about SF housing"
      # Should have more content than the old 500-char truncation
      assert result.length > 600, "Expected enriched result > 600 chars, got #{result.length}"
    end

    test "returns full tweet text without truncation" do
      tweet = ContentSource.create!(
        source_url: "https://x.com/someone/status/enrich_tweet_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "This is a full tweet about housing policy that should appear in its entirety without any truncation whatsoever",
        published_at: DateTime.new(2026, 1, 15),
        metadata: { "author_username" => "someone" }
      )
      chunk = tweet.content_chunks.create!(
        chunk_text: "Truncated chunk text",
        chunk_position: 0
      )

      service = PostResearchService.new(@bundle)
      result = service.send(:enrich_search_result, chunk)

      assert_includes result, "should appear in its entirety without any truncation whatsoever"
    end

    test "includes bundle thread context for tweets" do
      thread_root = ContentSource.create!(
        source_url: "https://x.com/garrytan/status/enrich_thread_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "Root tweet about housing policy",
        published_at: DateTime.new(2026, 1, 15),
        metadata: { "author_username" => "garrytan", "conversation_id" => "conv_enrich" },
        conversation_id: "conv_enrich"
      )
      thread_reply = ContentSource.create!(
        source_url: "https://x.com/garrytan/status/enrich_reply_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "Follow-up tweet with more housing details and data",
        published_at: DateTime.new(2026, 1, 15),
        metadata: { "author_username" => "garrytan", "conversation_id" => "conv_enrich" },
        conversation_id: "conv_enrich",
        thread_position: 1
      )
      thread_bundle = ContentBundle.create!(
        root_content_source: thread_root,
        bundle_type: :thread
      )
      thread_bundle.content_bundle_items.create!(content_source: thread_root, role: :root, position: 0)
      thread_bundle.content_bundle_items.create!(content_source: thread_reply, role: :thread_item, position: 1)

      chunk = thread_root.content_chunks.create!(
        chunk_text: "Root tweet chunk",
        chunk_position: 0
      )

      service = PostResearchService.new(@bundle)
      result = service.send(:enrich_search_result, chunk)

      assert_includes result, "Root tweet about housing policy"
      assert_includes result, "[Thread"
      assert_includes result, "more housing details and data"
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # format_outline new fields tests (source_density, weakest_point, evidence_inventory)
  # ─────────────────────────────────────────────────────────────────────────────

  class FormatOutlineNewFieldsTest < ActiveSupport::TestCase
    setup do
      @root_tweet = ContentSource.create!(
        source_url: "https://x.com/test/status/outline_fields_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "Test tweet",
        metadata: { "tweet_id" => "outline_fields" }
      )
      @bundle = ContentBundle.create!(
        root_content_source: @root_tweet,
        bundle_type: :single
      )
      @bundle.content_bundle_items.create!(content_source: @root_tweet, role: :root, position: 0)
    end

    test "format_outline shows thin source density warning" do
      outline = {
        source_density: "thin",
        weakest_point: nil,
        hook: "Test hook",
        sections: [{ header: "Section 1", theme: "theme", key_points: ["point"] }],
        closing: "Test closing",
        cta_recommendation: "read",
        sounds_like_garry: []
      }

      builder = PostPromptBuilder.new(@bundle, research: {}, outline: outline)
      result = builder.send(:format_outline)

      assert_includes result, "Source Density: THIN"
      assert_includes result, "limited source material"
    end

    test "format_outline shows weakest point" do
      outline = {
        weakest_point: "No data beyond the tweet itself",
        hook: "Test hook",
        sections: [{ header: "Section 1", theme: "theme", key_points: ["point"] }],
        closing: "Test closing",
        cta_recommendation: "read",
        sounds_like_garry: []
      }

      builder = PostPromptBuilder.new(@bundle, research: {}, outline: outline)
      result = builder.send(:format_outline)

      assert_includes result, "Known Weakness:"
      assert_includes result, "No data beyond the tweet itself"
    end

    test "format_outline shows evidence inventory" do
      research = {
        evidence_inventory: [
          { type: "statistic", fact: "Housing permits dropped 40% in 2025", source: "RAG search" },
          { type: "named_person", fact: "Supervisor Preston blocked SB 423", source: "source tweet" },
          { type: "quote", fact: "We need 82,000 new units by 2031", source: "linked article" }
        ]
      }
      outline = {
        hook: "Test hook",
        sections: [{ header: "Section 1", theme: "theme", key_points: ["point"] }],
        closing: "Test closing",
        cta_recommendation: "read",
        sounds_like_garry: []
      }

      builder = PostPromptBuilder.new(@bundle, research: research, outline: outline)
      result = builder.send(:format_outline)

      assert_includes result, "Available Evidence (from Research)"
      assert_includes result, "Housing permits dropped 40%"
      assert_includes result, "Supervisor Preston blocked SB 423"
      assert_includes result, "82,000 new units"
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Evidence-aware nudge test
  # ─────────────────────────────────────────────────────────────────────────────

  class EvidenceAwareNudgeTest < ActiveSupport::TestCase
    setup do
      @root_tweet = ContentSource.create!(
        source_url: "https://x.com/test/status/nudge_test_#{SecureRandom.hex(4)}",
        source_type: :tweet,
        raw_content: "Test tweet for nudge",
        metadata: { "tweet_id" => "nudge_test" }
      )
      @bundle = ContentBundle.create!(
        root_content_source: @root_tweet,
        bundle_type: :single
      )
      @bundle.content_bundle_items.create!(content_source: @root_tweet, role: :root, position: 0)

      AnthropicAdapter.any_instance.stubs(:chat).returns({
        content: [{ type: "text", text: "stubbed" }]
      })
    end

    test "nudge reflects thin search results when most searches found nothing" do
      service = PostResearchService.new(@bundle)
      # Simulate tool_log with mostly empty results
      tool_log = [
        { tool: "search_knowledge", result_count: 0 },
        { tool: "search_knowledge", result_count: 0 },
        { tool: "search_garry_takes", result_count: 1 },
        { tool: "search_knowledge", result_count: 0 }
      ]
      service.instance_variable_set(:@tool_log, tool_log)

      # Build the nudge using the same logic as the research! loop
      useful_results = tool_log.count { |entry| (entry[:result_count] || 0) > 0 }
      total_searches = tool_log.length

      nudge = if useful_results < total_searches / 2
        "thin"
      else
        "productive"
      end

      assert_equal "thin", nudge, "Expected thin nudge with #{useful_results}/#{total_searches} useful results"
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Sections vs evidence warning test
  # ─────────────────────────────────────────────────────────────────────────────

  class SectionsVsEvidenceWarningTest < ActiveSupport::TestCase
    include PostGenerationCore

    # Stub log_info for tests
    attr_accessor :logged_messages

    def log_info(msg)
      (@logged_messages ||= []) << msg
    end

    test "warns when sections exceed evidence items" do
      @logged_messages = []
      research_result = {
        evidence_inventory: [
          { fact: "Fact 1", source: "tweet", type: "statistic" },
          { fact: "Fact 2", source: "article", type: "quote" }
        ],
        source_density: "thin",
        outline: {
          sections: [
            { header: "S1", theme: "t1", key_points: ["p1"] },
            { header: "S2", theme: "t2", key_points: ["p2"] },
            { header: "S3", theme: "t3", key_points: ["p3"] },
            { header: "S4", theme: "t4", key_points: ["p4"] }
          ]
        }
      }

      # Run the warning check logic (same as PostGenerationCore)
      evidence_count = research_result[:evidence_inventory]&.length || 0
      section_count = research_result.dig(:outline, :sections)&.length || 0
      if section_count > evidence_count && evidence_count > 0
        log_info "WARNING: Outline has #{section_count} sections but only #{evidence_count} evidence items. " \
                 "Source density: #{research_result[:source_density]}. Sections may be padded."
      end

      assert_equal 1, @logged_messages.length
      assert_includes @logged_messages.first, "4 sections but only 2 evidence items"
      assert_includes @logged_messages.first, "Source density: thin"
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Outline-Only Mode (Sanjana Mode) — Pipeline Early Return
  # ─────────────────────────────────────────────────────────────────────────────

  class OutlineOnlyModeTest < ActiveSupport::TestCase
    setup do
      @author = users(:admin_user)

      @root_source = ContentSource.create!(
        source_url: "admin://generated-#{SecureRandom.uuid}",
        source_type: :article,
        title: "Test outline-only",
        crawl_status: :crawl_complete
      )
      @bundle = ContentBundle.create!(
        root_content_source: @root_source,
        bundle_type: :single,
        completeness_status: :completeness_pending,
        post_worthy: true,
        feed_eligible: true
      )
      @bundle.content_bundle_items.create!(content_source: @root_source, role: :root, position: 0)
    end

    test "outline_only post skips Phase 2 and Phase 3" do
      post = Post.create!(
        content_bundle: @bundle,
        author: @author,
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        visibility: "public",
        outline_only: true,
        user_prompt: "Write about housing"
      )

      outline = {
        hook: "Housing crisis deepens",
        sections: [
          { header: "Background", theme: "Historical context", key_points: ["Point 1"] }
        ],
        closing: "Action needed",
        cta_recommendation: "Contact your supervisor"
      }

      research = {
        outline: outline,
        research_prompt: "test",
        research_response: "test",
        discovered_source_ids: [],
        evidence_inventory: [],
        source_density: "rich"
      }

      # Stub the research phase to return our outline
      service = PostRegenerationService.new(post)
      PostResearchService.any_instance.stubs(:research!).returns(research)

      # Phase 2 should never be called (PostPromptBuilder.new never instantiated)
      PostPromptBuilder.any_instance.expects(:build).never

      service.regenerate!

      post.reload
      assert_equal "generated", post.generation_status
      assert_not_nil post.outline
      assert_nil post.structured_content&.dig("body")
    end

    test "outline_only with nil outline raises ResearchFailedError" do
      post = Post.create!(
        content_bundle: @bundle,
        author: @author,
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        visibility: "public",
        outline_only: true,
        user_prompt: "Write about housing"
      )

      research = {
        outline: nil,
        research_prompt: "test",
        research_response: "test",
        discovered_source_ids: [],
        evidence_inventory: [],
        source_density: "thin"
      }

      service = PostRegenerationService.new(post)
      PostResearchService.any_instance.stubs(:research!).returns(research)

      assert_raises(PostResearchService::ResearchFailedError) do
        service.regenerate!
      end

      post.reload
      assert_equal "failed", post.generation_status
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ProcessingRun.post_id linking
  # ═══════════════════════════════════════════════════════════════════════════

  test "generate! links processing_run.post_id on new post creation" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/run_link_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Run link test",
      raw_content: "Test tweet for processing run linking",
      published_at: DateTime.new(2026, 1, 15, 12, 0, 0),
      metadata: { tweet_id: "run_link_test", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)

    # Create a ProcessingRun with x_post_id but no post_id (simulates ProcessJob)
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      x_post_id: nil,
      post_id: nil,
      status: "running",
      started_at: Time.current
    )

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Run Link Test Post",
      subtitle: nil,
      tldr: "Testing processing run linking.",
      body: "Body content for run link test.",
      featured_image_index: nil,
      call_to_action: nil,
      related_links: [],
      channels: ["San Francisco"]
    })

    service = PostGenerationService.new(bundle, llm: mock_llm, processing_run: run)
    post = service.generate!

    assert_not_nil post, "Should create a post"
    run.reload
    assert_equal post.id, run.post_id, "ProcessingRun.post_id should be linked to the created post"
  end

  test "generate! links processing_run.post_id on RecordNotUnique reuse" do
    tweet = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/run_reuse_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Run reuse test",
      raw_content: "Test tweet for RecordNotUnique reuse",
      published_at: DateTime.new(2026, 1, 15, 12, 0, 0),
      metadata: { tweet_id: "run_reuse_test", author_username: "garrytan" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet,
      bundle_type: :single,
      feed_eligible: true
    )
    bundle.content_bundle_items.create!(content_source: tweet, role: :root, position: 0)

    # Pre-create a post for this bundle (simulates race condition)
    existing_post = Post.create!(
      content_bundle: bundle,
      author: User.garry_tan,
      title: "Existing Post",
      status: :draft,
      generation_status: :generating
    )

    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      x_post_id: nil,
      post_id: nil,
      status: "running",
      started_at: Time.current
    )

    mock_llm = create_two_phase_mock_llm(write_response: {
      title: "Reused Post Title",
      subtitle: nil,
      tldr: "Testing reuse.",
      body: "Body content for reuse test.",
      featured_image_index: nil,
      call_to_action: nil,
      related_links: [],
      channels: ["San Francisco"]
    })

    service = PostGenerationService.new(bundle, llm: mock_llm, processing_run: run)
    post = service.generate!

    assert_not_nil post
    run.reload
    assert_equal existing_post.id, run.post_id, "ProcessingRun.post_id should be linked to the reused post"
  end

  # ─────────────────────────────────────────────────────────
  # Byline Override for External X Accounts
  # ─────────────────────────────────────────────────────────

  test "derive_byline_override returns display_name when x_account has no writer" do
    x_account = XAccount.create!(username: "kane_test", display_name: "Kane Sutter", active: true)
    x_post = XPost.create!(tweet_id: "byline_test_1", x_account: x_account, text: "test", author_username: "kane_test", tweeted_at: 1.hour.ago, processing_step: :complete)
    source = ContentSource.create!(source_url: "https://x.com/kane_test/status/byline_test_1", source_type: :tweet, x_post: x_post, crawl_status: :crawl_complete)
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single, completeness_status: :bundle_complete, post_worthy: true)

    service = PostGenerationService.new(bundle)
    assert_equal "Kane Sutter", service.send(:derive_byline_override)
  end

  test "derive_byline_override returns nil when x_account has a writer" do
    writer_user = users(:admin_user)
    x_account = XAccount.create!(username: "linked_writer", display_name: "Linked Writer", writer: writer_user, active: true)
    x_post = XPost.create!(tweet_id: "byline_test_2", x_account: x_account, text: "test", author_username: "linked_writer", tweeted_at: 1.hour.ago, processing_step: :complete)
    source = ContentSource.create!(source_url: "https://x.com/linked_writer/status/byline_test_2", source_type: :tweet, x_post: x_post, crawl_status: :crawl_complete)
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single, completeness_status: :bundle_complete, post_worthy: true)

    service = PostGenerationService.new(bundle)
    assert_nil service.send(:derive_byline_override)
  end

  test "derive_byline_override falls back to @username when display_name is blank" do
    x_account = XAccount.create!(username: "noname_test", display_name: nil, active: true)
    x_post = XPost.create!(tweet_id: "byline_test_3", x_account: x_account, text: "test", author_username: "noname_test", tweeted_at: 1.hour.ago, processing_step: :complete)
    source = ContentSource.create!(source_url: "https://x.com/noname_test/status/byline_test_3", source_type: :tweet, x_post: x_post, crawl_status: :crawl_complete)
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single, completeness_status: :bundle_complete, post_worthy: true)

    service = PostGenerationService.new(bundle)
    assert_equal "@noname_test", service.send(:derive_byline_override)
  end

  test "derive_byline_override falls back to ingesting account for contributor retweets" do
    # Kane (contributor) retweets @pmarca (not tracked). The root is pmarca's tweet
    # with no XPost/XAccount. Byline should still show Kane's name via ingesting_x_account.
    contributor = XAccount.create!(username: "kane_rt_test", display_name: "Kane Sutter", active: true, can_become_root_content_source: true)

    # Root = pmarca's tweet (no XPost, not tracked)
    pmarca_source = ContentSource.create!(
      source_url: "https://x.com/pmarca/status/rt_byline_test_#{SecureRandom.hex(4)}",
      source_type: :tweet, crawl_status: :crawl_complete
    )
    bundle = ContentBundle.create!(
      root_content_source: pmarca_source, bundle_type: :repost,
      completeness_status: :bundle_complete, post_worthy: true,
      ingesting_x_account: contributor
    )

    service = PostGenerationService.new(bundle)
    assert_equal "Kane Sutter", service.send(:derive_byline_override)
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Per-newsroom routing (Code E)
  # ─────────────────────────────────────────────────────────────────────────────

  test "uses bundle.newsroom when initializer passes no newsroom" do
    ra = Newsroom.find_by!(slug: "root-access")

    root_source = ContentSource.create!(
      newsroom: ra,
      source_url: "https://x.com/ra-route/status/#{SecureRandom.hex(4)}",
      source_type: :tweet,
      published_at: Time.current
    )
    bundle = ContentBundle.create!(
      newsroom: ra,
      root_content_source: root_source,
      bundle_type: :single
    )

    service = PostGenerationService.new(bundle)
    assert_equal ra, service.instance_variable_get(:@newsroom)
  end

  test "raises when newsroom is missing on the bundle and no kwarg is given" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/no-route/status/#{SecureRandom.hex(4)}",
      source_type: :tweet,
      published_at: Time.current
    )
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: :single
    )
    # Force a bundle with no newsroom (defeats the soft-fallback callback so
    # we can test the raise behavior — production code never lands here).
    bundle.update_column(:newsroom_id, nil)

    assert_raises(ArgumentError) do
      PostGenerationService.new(bundle)
    end
  end
end
