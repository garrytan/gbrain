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
  test "MIN_PUBLISH_DATE is January 1, 2026" do
    assert_equal Date.new(2026, 1, 1), PostGenerationService::MIN_PUBLISH_DATE
  end

  test "generate! returns nil for bundles with content before MIN_PUBLISH_DATE" do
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

    # Create mock LLM client that returns a valid tool_use response
    mock_llm = Object.new
    mock_llm.define_singleton_method(:chat) do |**kwargs|
      {
        content: "",
        tool_use: [
          {
            name: "create_post",
            input: {
              title: "Test Post Title",
              subtitle: "A subtitle for the test post",
              tldr: "This is the TL;DR summary.",
              body: "This is the body content with **markdown**.",
              featured_image_index: nil,
              call_to_action: { type: "share", text: "Share this post" },
              related_links: [],
              channels: ["San Francisco"]
            }
          }
        ]
      }
    end

    service = PostGenerationService.new(bundle, llm: mock_llm)
    post = service.generate!

    assert_not_nil post, "Should create a post"
    assert_not_nil post.generation_prompt, "Should save generation_prompt"
    assert_not_nil post.generation_response, "Should save generation_response"

    # Verify prompt contains expected content
    assert_includes post.generation_prompt, "garrytan", "Prompt should include tweet author"
    assert_includes post.generation_prompt, "This is a test tweet", "Prompt should include tweet content"

    # Verify response is valid JSON
    parsed_response = JSON.parse(post.generation_response)
    assert_equal "Test Post Title", parsed_response["title"]
    assert_equal "A subtitle for the test post", parsed_response["subtitle"]
    assert_equal "This is the TL;DR summary.", parsed_response["tldr"]
  end
end
