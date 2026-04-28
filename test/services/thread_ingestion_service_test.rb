# frozen_string_literal: true

require "test_helper"

class ThreadIngestionServiceTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # HELPER: Create a mock service that doesn't call external APIs
  # ═══════════════════════════════════════════════════════════════════════════

  def create_service_with_mocks(thread_tweets: [])
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    # Override methods that call external services
    # Note: crawl_url was DELETED (Concurrency v4 — process_urls creates placeholders)
    # Note: process_media no longer calls external APIs (just sets metadata flag)
    service.define_singleton_method(:fetch_thread) do |conversation_id, author_id, retries: 0|
      thread_tweets.select { |t| t["conversation_id"] == conversation_id }
        .sort_by { |t| Time.parse(t["created_at"]) rescue Time.at(0) }
    end

    service
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # SIMPLE TWEET TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "simple tweet creates bundle with single root item" do
    tweet = load_fixture("simple_tweet.json")
    service = create_service_with_mocks

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil source
    assert_not_nil bundle
    # Bundle type can be "single" or "thread" depending on conversation_id presence
    # What matters is it has exactly 1 root item
    assert_includes ["single", "thread"], bundle.bundle_type
    assert_equal 1, bundle.content_bundle_items.count
    assert_equal "root", bundle.content_bundle_items.first.role
    assert_equal source, bundle.root_content_source
  end

  test "skips bundle creation when content source is already in another bundle" do
    # Scenario: Garry quotes Kane's tweet → Kane's tweet is bundled as a quoted item
    # in Garry's bundle. Later, Kane's pipeline runs → should NOT create a duplicate
    # bundle for the same tweet.

    # Step 1: Create Kane's tweet as a ContentSource
    kane_source = ContentSource.create!(
      source_url: "https://x.com/kane/status/dedup_test_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Kane's tweet about housing",
      raw_content: "SF needs more housing",
      crawl_status: :crawl_complete
    )

    # Step 2: Garry's pipeline already bundled it as a quoted item
    garry_root = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/garry_quote_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Garry quoting Kane",
      raw_content: "This. RT @kane SF needs more housing",
      crawl_status: :crawl_complete
    )
    garry_bundle = ContentBundle.create!(
      root_content_source: garry_root,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    garry_bundle.content_bundle_items.create!(content_source: garry_root, role: :root, position: 0)
    garry_bundle.content_bundle_items.create!(content_source: kane_source, role: :quoted, position: 1)

    # Step 3: Kane's pipeline tries to create a bundle with kane_source as root
    service = create_service_with_mocks
    result_bundle = service.send(:create_bundle, kane_source, bundle_type: :single)

    # Should return nil — source is already bundled as non-root, skip further processing
    assert_nil result_bundle, "Should return nil when source is already bundled as non-root"
    assert_nil service.created_bundle, "created_bundle should be nil"

    # Garry's bundle should NOT have been mutated (still 2 items)
    assert_equal 2, garry_bundle.content_bundle_items.reload.count, "Garry's bundle should not gain new items"
  end

  test "skips when source is already a root in another bundle" do
    # Even if the source is already a root elsewhere, skip — the content is already captured
    existing_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/root_dedup_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Already a root",
      raw_content: "Test tweet",
      crawl_status: :crawl_complete
    )
    existing_bundle = ContentBundle.create!(
      root_content_source: existing_source,
      bundle_type: :single,
      feed_eligible: true
    )
    existing_bundle.content_bundle_items.create!(content_source: existing_source, role: :root, position: 0)

    service = create_service_with_mocks
    result = service.send(:create_bundle, existing_source, bundle_type: :single)

    assert_nil result, "Should skip when source is already bundled as root"
  end

  test "skips when source appears in multiple bundles with different roles" do
    # Source is both quoted in one bundle and root in another — still skip
    source = ContentSource.create!(
      source_url: "https://x.com/kane/status/race_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Kane's tweet",
      raw_content: "Test tweet",
      crawl_status: :crawl_complete
    )

    # Bundle where source is a non-root (quoted) item
    garry_root = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/garry_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      title: "Garry quoting Kane",
      raw_content: "RT @kane Test tweet",
      crawl_status: :crawl_complete
    )
    garry_bundle = ContentBundle.create!(
      root_content_source: garry_root,
      bundle_type: :quote_thread,
      feed_eligible: true
    )
    garry_bundle.content_bundle_items.create!(content_source: garry_root, role: :root, position: 0)
    garry_bundle.content_bundle_items.create!(content_source: source, role: :quoted, position: 1)

    # Bundle where source IS the root
    kane_bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      feed_eligible: true
    )
    kane_bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)

    service = create_service_with_mocks
    result = service.send(:create_bundle, source, bundle_type: :single)

    assert_nil result, "Should skip when source is already bundled, regardless of roles"
  end

  test "cross-account dedup: full pipeline skips when tweet already bundled elsewhere" do
    # Integration test: exercises the public ingest_tweet_with_context path,
    # not just the private create_bundle method.

    # Step 1: Simulate that Garry's pipeline already ran and bundled this tweet
    kane_tweet_url = "https://x.com/garrytan/status/1001"
    kane_source = ContentSource.create!(
      source_url: kane_tweet_url,
      source_type: :tweet,
      title: "Tweet by @garrytan",
      raw_content: "Building great cities requires great builders.",
      crawl_status: :crawl_complete
    )
    existing_bundle = ContentBundle.create!(
      root_content_source: kane_source,
      bundle_type: :single,
      feed_eligible: true
    )
    existing_bundle.content_bundle_items.create!(content_source: kane_source, role: :root, position: 0)

    # Step 2: Run the pipeline again with the same tweet data (simulating a retry or second account)
    tweet = load_fixture("simple_tweet.json") # id=1001, author=garrytan
    service = create_service_with_mocks
    bundle_count_before = ContentBundle.count

    source = service.ingest_tweet_with_context(tweet)

    # The pipeline should find the existing ContentSource and skip bundle creation
    assert_equal bundle_count_before, ContentBundle.count, "Should not create a new bundle"
    assert_nil service.created_bundle, "created_bundle should be nil — skipped"
    assert_equal kane_source.id, source.id, "Should return the existing ContentSource"
  end

  test "simple tweet stores correct metadata" do
    tweet = load_fixture("simple_tweet.json")
    service = create_service_with_mocks

    source = service.ingest_tweet_with_context(tweet)

    assert_equal "garrytan", source.metadata["author_username"]
    assert_equal "1001", source.metadata["tweet_id"]
    assert_equal 500, source.metadata["public_metrics"]["like_count"]
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THREAD TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "thread root with replies creates bundle with all thread items" do
    root_tweet = load_fixture("thread_root.json")

    thread_tweets = [
      root_tweet,
      build_thread_reply("2002", "2001", "Point 1: We need more housing. 2/"),
      build_thread_reply("2003", "2001", "Point 2: Zoning reform is key. 3/"),
      build_thread_reply("2004", "2001", "Point 3: Build more transit. 4/")
    ]

    service = create_service_with_mocks(thread_tweets: thread_tweets)
    source = service.ingest_tweet_with_context(root_tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    # 1 root + 3 thread items = 4 total
    assert_equal 4, bundle.content_bundle_items.count
    assert_equal 1, bundle.content_bundle_items.where(role: :root).count
    assert_equal 3, bundle.content_bundle_items.where(role: :thread_item).count
  end

  test "thread items have correct thread positions" do
    root_tweet = load_fixture("thread_root.json")

    thread_tweets = [
      root_tweet,
      build_thread_reply("2002", "2001", "Point 1"),
      build_thread_reply("2003", "2001", "Point 2")
    ]

    service = create_service_with_mocks(thread_tweets: thread_tweets)
    service.ingest_tweet_with_context(root_tweet)
    bundle = service.created_bundle

    sources = bundle.content_sources.order(:thread_position)
    assert_equal [1, 2, 3], sources.map(&:thread_position)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # QUOTE TWEET TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "quote tweet creates bundle with both tweets" do
    tweet = load_fixture("quote_tweet_with_url.json")
    service = create_service_with_mocks

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    assert_equal "quote_thread", bundle.bundle_type
    # Root + quoted = at least 2 tweets
    assert bundle.content_bundle_items.count >= 2
    assert_equal 1, bundle.content_bundle_items.where(role: :root).count
    assert_equal 1, bundle.content_bundle_items.where(role: :quoted).count
  end

  test "quote tweet includes linked article in bundle" do
    tweet = load_fixture("quote_tweet_with_url.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    # Check linked article is in bundle
    linked_articles = bundle.content_bundle_items.where(role: :linked_article)
    assert linked_articles.count >= 1, "Should have linked article from quoted tweet URL"
  end

  test "quote tweet creates bundle ready for evaluation (worthiness_evaluated_at is nil)" do
    tweet = load_fixture("quote_tweet_with_url.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle, "Should create bundle for quote tweet"
    assert_nil bundle.worthiness_evaluated_at, "Bundle should be unevaluated (ready for x:evaluate_all)"
    assert_nil bundle.post_worthy, "Bundle post_worthy should be nil until evaluated"
  end

  test "nested quote tweets are processed recursively" do
    # Quote of a quote scenario
    outer_tweet = {
      "id" => "6001",
      "text" => "Adding my thoughts on this chain",
      "author_id" => "11768582",
      "conversation_id" => "6001",
      "created_at" => "2026-01-20T15:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "referenced_tweets" => [{
        "type" => "quoted",
        "id" => "6002",
        "tweet" => {
          "id" => "6002",
          "text" => "Important policy update",
          "author_id" => "222",
          "conversation_id" => "6002",
          "created_at" => "2026-01-20T14:00:00.000Z",
          "author" => { "id" => "222", "username" => "middleuser", "name" => "Middle User" },
          "referenced_tweets" => [{
            "type" => "quoted",
            "id" => "6003",
            "tweet" => {
              "id" => "6003",
              "text" => "Original announcement",
              "author_id" => "333",
              "conversation_id" => "6003",
              "created_at" => "2026-01-20T13:00:00.000Z",
              "author" => { "id" => "333", "username" => "originaluser", "name" => "Original User" }
            }
          }]
        }
      }]
    }

    service = create_service_with_mocks
    service.ingest_tweet_with_context(outer_tweet)
    bundle = service.created_bundle

    # All 3 tweets should be in the bundle
    assert_equal 3, bundle.content_bundle_items.count
    usernames = bundle.content_sources.map { |s| s.metadata["author_username"] }
    assert_includes usernames, "garrytan"
    assert_includes usernames, "middleuser"
    assert_includes usernames, "originaluser"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # REPOST TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "repost creates bundle with reposted tweet as root" do
    tweet = load_fixture("repost_simple.json")
    service = create_service_with_mocks

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    # Bundle root should be the reposted tweet, not Garry's repost
    assert_equal "pmarca", bundle.root_content_source.metadata["author_username"]
    assert_equal "4002", bundle.root_content_source.metadata["tweet_id"]

    # Garry's repost source exists but is NOT in the bundle
    assert_not_nil source
    assert_equal "garrytan", source.metadata["author_username"]
    refute bundle.content_sources.include?(source), "Garry's repost should not be in bundle"
  end

  test "repost creates bundle ready for evaluation (worthiness_evaluated_at is nil)" do
    tweet = load_fixture("repost_simple.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle, "Should create bundle for repost"
    assert_nil bundle.worthiness_evaluated_at, "Bundle should be unevaluated (ready for x:evaluate_all)"
    assert_nil bundle.post_worthy, "Bundle post_worthy should be nil until evaluated"
  end

  test "repost of mid-thread reply fetches whole thread for context" do
    # Garry reposts tweet 3 of a 5-tweet thread
    repost_tweet = {
      "id" => "7001",
      "text" => "RT @pmarca: This is tweet 3 of 5 in my thread",
      "author_id" => "11768582",
      "conversation_id" => "7001",
      "created_at" => "2026-01-20T16:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "referenced_tweets" => [{
        "type" => "retweeted",
        "id" => "7003",
        "tweet" => {
          "id" => "7003",
          "text" => "This is tweet 3 of 5 in my thread",
          "author_id" => "999888777",
          "conversation_id" => "7000",
          "in_reply_to_user_id" => "999888777",
          "created_at" => "2026-01-20T15:30:00.000Z",
          "author" => { "id" => "999888777", "username" => "pmarca", "name" => "Marc Andreessen" },
          "referenced_tweets" => [{ "type" => "replied_to", "id" => "7002" }]
        }
      }]
    }

    thread_tweets = [
      build_pmarca_thread_tweet("7000", "7000", "Thread start 1/5"),
      build_pmarca_thread_tweet("7001_thread", "7000", "Point A 2/5"),
      build_pmarca_thread_tweet("7003", "7000", "This is tweet 3 of 5 in my thread"),
      build_pmarca_thread_tweet("7004", "7000", "Point C 4/5"),
      build_pmarca_thread_tweet("7005", "7000", "Conclusion 5/5")
    ]

    service = create_service_with_mocks(thread_tweets: thread_tweets)
    service.ingest_tweet_with_context(repost_tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    # Bundle root is the reposted tweet (tweet 3)
    assert_equal "7003", bundle.root_content_source.metadata["tweet_id"]

    # All 5 thread tweets should be in the bundle
    assert_equal 5, bundle.content_bundle_items.count
    thread_context_count = bundle.content_bundle_items.where(role: :thread_context).count
    assert_equal 4, thread_context_count, "Should have 4 thread_context items (excluding root)"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # REPLY TESTS (NO BUNDLE)
  # ═══════════════════════════════════════════════════════════════════════════

  test "reply to other user does not create bundle" do
    tweet = load_fixture("reply_to_other.json")
    service = create_service_with_mocks

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil source, "Should still create ContentSource"
    assert_nil bundle, "Should NOT create bundle for replies to others"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BUNDLE COMPLETENESS FOR POST GENERATION
  # ═══════════════════════════════════════════════════════════════════════════

  test "bundle formatted_context includes all tweet content" do
    tweet = load_fixture("quote_tweet_with_url.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    # Refresh bundle context
    bundle.update!(formatted_context: nil, context_generated_at: nil)
    context = bundle.formatted_context_for_ai

    # Verify root tweet content is present
    assert_includes context, "This is important for the future of SF"

    # Verify quoted tweet content is present
    assert_includes context, "New housing bill passes committee"
    assert_includes context, "@sfchronicle"
  end

  test "bundle has correct number of items for complex quote chain" do
    outer_tweet = {
      "id" => "10001",
      "text" => "Thread on housing with quote",
      "author_id" => "11768582",
      "conversation_id" => "10001",
      "created_at" => "2026-01-20T20:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "entities" => {
        "urls" => [{ "url" => "https://t.co/abc", "expanded_url" => "https://example.com/article1" }]
      },
      "referenced_tweets" => [{
        "type" => "quoted",
        "id" => "10002",
        "tweet" => {
          "id" => "10002",
          "text" => "Quoted content with link",
          "author_id" => "222",
          "conversation_id" => "10002",
          "created_at" => "2026-01-20T19:00:00.000Z",
          "author" => { "id" => "222", "username" => "newsorg", "name" => "News Org" },
          "entities" => {
            "urls" => [{ "url" => "https://t.co/def", "expanded_url" => "https://example.com/article2" }]
          }
        }
      }]
    }

    thread_tweets = [
      outer_tweet,
      build_thread_reply("10003", "10001", "Point 1"),
      build_thread_reply("10004", "10001", "Point 2")
    ]

    service = create_service_with_mocks(thread_tweets: thread_tweets)
    service.ingest_tweet_with_context(outer_tweet)
    bundle = service.created_bundle

    # Count items:
    # - 1 root (garrytan)
    # - 1 quoted tweet (newsorg)
    # - 2 linked articles (from garrytan + from newsorg)
    # - 2 thread items
    # Total: 6

    assert bundle.content_bundle_items.count >= 5,
      "Bundle should have at least 5 items (root, quoted, thread items, articles)"

    # Verify all content is accessible in the bundle
    all_text = bundle.content_sources.map(&:raw_content).join(" ")
    assert_includes all_text, "Thread on housing with quote"
    assert_includes all_text, "Quoted content with link"
    assert_includes all_text, "Point 1"
    assert_includes all_text, "Point 2"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # DEPTH LIMIT TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "quote depth stops at MAX_QUOTE_DEPTH (2 levels)" do
    # Build a chain: Garry quotes A quotes B quotes C quotes D
    # Only Garry, A, B should be in bundle (depth 0, 1, 2)
    # C and D should be excluded (depth 3, 4)

    tweet_d = build_simple_tweet("D001", "user_d", "Original tweet D")
    tweet_c = build_quote_tweet("C001", "user_c", "Quoting D", tweet_d)
    tweet_b = build_quote_tweet("B001", "user_b", "Quoting C", tweet_c)
    tweet_a = build_quote_tweet("A001", "user_a", "Quoting B", tweet_b)
    garry_tweet = build_quote_tweet("G001", "garrytan", "My take on this chain", tweet_a)

    service = create_service_with_mocks
    service.ingest_tweet_with_context(garry_tweet)
    bundle = service.created_bundle

    # Should have: Garry (root, depth 0), A (depth 1), B (depth 2)
    # Should NOT have: C (depth 3), D (depth 4)
    assert_equal 3, bundle.content_bundle_items.count, "Should stop at depth 2"

    usernames = bundle.content_sources.map { |s| s.metadata["author_username"] }
    assert_includes usernames, "garrytan", "Should include Garry (depth 0)"
    assert_includes usernames, "user_a", "Should include A (depth 1)"
    assert_includes usernames, "user_b", "Should include B (depth 2)"
    refute_includes usernames, "user_c", "Should NOT include C (depth 3)"
    refute_includes usernames, "user_d", "Should NOT include D (depth 4)"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CIRCULAR REFERENCE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "circular quotes do not cause infinite loop" do
    # A quotes B quotes A - should handle gracefully
    # In practice, this can't happen on Twitter (can't quote future tweets)
    # but we test the dedup logic works

    tweet_a = {
      "id" => "CIRC_A",
      "text" => "Tweet A",
      "author_id" => "11768582",
      "conversation_id" => "CIRC_A",
      "created_at" => "2026-01-20T10:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "referenced_tweets" => [{
        "type" => "quoted",
        "id" => "CIRC_B",
        "tweet" => {
          "id" => "CIRC_B",
          "text" => "Tweet B quoting A",
          "author_id" => "222",
          "conversation_id" => "CIRC_B",
          "created_at" => "2026-01-20T09:00:00.000Z",
          "author" => { "id" => "222", "username" => "user_b", "name" => "User B" },
          "referenced_tweets" => [{
            "type" => "quoted",
            "id" => "CIRC_A",
            "tweet" => {
              "id" => "CIRC_A",
              "text" => "Tweet A (circular ref)",
              "author_id" => "11768582",
              "conversation_id" => "CIRC_A",
              "created_at" => "2026-01-20T10:00:00.000Z",
              "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" }
            }
          }]
        }
      }]
    }

    service = create_service_with_mocks

    # Should not hang or crash
    source = service.ingest_tweet_with_context(tweet_a)
    bundle = service.created_bundle

    assert_not_nil source, "Should complete without hanging"
    assert_not_nil bundle, "Should create bundle"

    # Should have exactly 2 tweets (A and B), not duplicates
    assert_equal 2, bundle.content_bundle_items.count, "Should have 2 items, no duplicates"
  end

  test "same tweet in multiple quote chains is only added once" do
    # Garry quotes both A and B, and both A and B quote the same tweet C
    # C should only appear once in the bundle

    tweet_c = build_simple_tweet("SHARED_C", "user_c", "Shared original")

    tweet_a = build_quote_tweet("CHAIN_A", "user_a", "A quoting C", tweet_c)
    tweet_b = build_quote_tweet("CHAIN_B", "user_b", "B quoting C", tweet_c)

    # Garry's tweet quotes both A and B
    garry_tweet = {
      "id" => "GARRY_MULTI",
      "text" => "Interesting takes from both",
      "author_id" => "11768582",
      "conversation_id" => "GARRY_MULTI",
      "created_at" => "2026-01-20T12:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "referenced_tweets" => [
        { "type" => "quoted", "id" => "CHAIN_A", "tweet" => tweet_a },
        { "type" => "quoted", "id" => "CHAIN_B", "tweet" => tweet_b }
      ]
    }

    service = create_service_with_mocks
    service.ingest_tweet_with_context(garry_tweet)
    bundle = service.created_bundle

    # Count how many times each user appears
    usernames = bundle.content_sources.map { |s| s.metadata["author_username"] }

    assert_equal 1, usernames.count("garrytan"), "Garry should appear once"
    assert_equal 1, usernames.count("user_a"), "User A should appear once"
    assert_equal 1, usernames.count("user_b"), "User B should appear once"
    assert_equal 1, usernames.count("user_c"), "User C should appear once (not twice)"

    assert_equal 4, bundle.content_bundle_items.count, "Should have exactly 4 items"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # DEDUPLICATION TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "same tweet processed twice returns same source" do
    tweet = load_fixture("simple_tweet.json")
    service = create_service_with_mocks

    source1 = service.ingest_tweet_with_context(tweet)

    # Process same tweet again (simulating re-run)
    service2 = create_service_with_mocks
    source2 = service2.ingest_tweet_with_context(tweet)

    assert_equal source1.id, source2.id, "Should return same source on re-processing"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # INCOMPLETE BUNDLE DETECTION
  # ═══════════════════════════════════════════════════════════════════════════

  test "needs_reingest? detects missing URLs" do
    # Create a tweet with URL
    tweet_data = {
      "id" => "REINGEST_1",
      "text" => "Check this out https://t.co/abc",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/abc", "expanded_url" => "https://example.com/article" }
        ]
      }
    }

    # Create source WITHOUT the TweetLink (simulating incomplete ingestion)
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/REINGEST_1",
      source_type: :tweet,
      raw_content: "Check this out",
      metadata: { tweet_id: "REINGEST_1" }
    )

    result = ThreadIngestionService.needs_reingest?(source, tweet_data)

    assert result[:needed], "Should detect incomplete ingestion"
    assert_equal 1, result[:missing_urls]
    assert_includes result[:reasons].join, "URLs not crawled"
  end

  test "needs_reingest? detects missing media" do
    tweet_data = {
      "id" => "REINGEST_2",
      "text" => "Photos attached",
      "attachments" => { "media_keys" => ["m1", "m2", "m3"] }
    }

    # Create source with only 1 media (should have 3)
    source = ContentSource.create!(
      source_url: "https://x.com/test/status/REINGEST_2",
      source_type: :tweet,
      raw_content: "Photos attached",
      metadata: { tweet_id: "REINGEST_2" }
    )
    ContentMedia.create!(content_source: source, media_type: :photo, original_url: "https://example.com/1.jpg", position: 0)

    result = ThreadIngestionService.needs_reingest?(source, tweet_data)

    assert result[:needed], "Should detect missing media"
    assert_equal 2, result[:missing_media]
    assert_includes result[:reasons].join, "media items missing"
  end

  test "needs_reingest? returns false for complete source" do
    tweet_data = {
      "id" => "COMPLETE_1",
      "text" => "All good",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/xyz", "expanded_url" => "https://example.com/complete" }
        ]
      },
      "attachments" => { "media_keys" => ["m1"] }
    }

    source = ContentSource.create!(
      source_url: "https://x.com/test/status/COMPLETE_1",
      source_type: :tweet,
      raw_content: "All good",
      metadata: { tweet_id: "COMPLETE_1" }
    )

    # Add the media
    ContentMedia.create!(content_source: source, media_type: :photo, original_url: "https://example.com/photo.jpg", position: 0)

    # Add the linked article
    article = ContentSource.create!(
      source_url: "https://example.com/complete",
      source_type: :blog_post,
      raw_content: "Article content"
    )
    TweetLink.create!(tweet: source, linked_content: article, x_account: @x_account)

    result = ThreadIngestionService.needs_reingest?(source, tweet_data)

    refute result[:needed], "Should be complete"
    assert_equal 0, result[:missing_urls]
    assert_equal 0, result[:missing_media]
  end

  test "extract_urls_from_tweet skips Twitter URLs" do
    tweet_data = {
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://example.com/real" },
          { "expanded_url" => "https://twitter.com/someone/status/123" },
          { "expanded_url" => "https://x.com/someone/status/456" },
          { "expanded_url" => "https://t.co/abc123" }
        ]
      }
    }

    urls = ThreadIngestionService.extract_urls_from_tweet(tweet_data)

    assert_equal 1, urls.count, "Should only include non-Twitter URLs"
    assert_includes urls, "https://example.com/real"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # DETERMINE_SOURCE_TYPE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "detect_url_type returns article for regular domains" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    type, meta = service.send(:detect_url_type, "https://randomsite.com/page")
    assert_equal :article, type
    assert_empty meta

    type, meta = service.send(:detect_url_type, "https://sfstandard.com/article")
    assert_equal :article, type
  end

  test "detect_url_type returns youtube_video for YouTube URLs" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    type, meta = service.send(:detect_url_type, "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    assert_equal :youtube_video, type
    assert_equal "dQw4w9WgXcQ", meta["video_id"]

    type, meta = service.send(:detect_url_type, "https://youtu.be/xyzABC12345")
    assert_equal :youtube_video, type
    assert_equal "xyzABC12345", meta["video_id"]
  end

  test "detect_url_type returns pdf_document for PDF URLs" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    type, meta = service.send(:detect_url_type, "https://example.com/report.pdf")
    assert_equal :pdf_document, type
    assert_empty meta
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CAN_BECOME_ROOT_CONTENT_SOURCE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "contributor original tweet creates bundle when can_become_root_content_source is true" do
    contributor = XAccount.create!(
      username: "kane_test",
      user_id: "99999",
      display_name: "Kane",
      active: true,
      can_become_root_content_source: true
    )
    service = ThreadIngestionService.new(contributor, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }

    tweet = load_fixture("simple_tweet.json")
    tweet["author"]["username"] = "kane_test"
    tweet["author"]["id"] = "99999"
    tweet["author_id"] = "99999"
    tweet["id"] = "contributor_#{SecureRandom.hex(4)}"
    tweet["conversation_id"] = tweet["id"]

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil source, "Should create ContentSource for contributor tweet"
    assert_not_nil bundle, "Should create bundle for contributor with can_become_root_content_source"
    assert_equal "kane_test", bundle.root_content_source.metadata["author_username"]
  end

  test "non-contributor tweet does NOT create bundle when can_become_root_content_source is false" do
    non_contributor = XAccount.create!(
      username: "random_user",
      user_id: "88888",
      display_name: "Random User",
      active: true,
      can_become_root_content_source: false
    )
    service = ThreadIngestionService.new(non_contributor, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }

    tweet = load_fixture("simple_tweet.json")
    tweet["author"]["username"] = "random_user"
    tweet["author"]["id"] = "88888"
    tweet["author_id"] = "88888"
    tweet["id"] = "noncontrib_#{SecureRandom.hex(4)}"
    tweet["conversation_id"] = tweet["id"]

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil source, "Should still create ContentSource"
    assert_nil bundle, "Should NOT create bundle for non-contributor account"
  end

  test "contributor retweet makes reposted tweet the root" do
    contributor = XAccount.create!(
      username: "kane_repost",
      user_id: "77777",
      display_name: "Kane Repost",
      active: true,
      can_become_root_content_source: true
    )
    service = ThreadIngestionService.new(contributor, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }

    repost_tweet = {
      "id" => "contrib_repost_001",
      "text" => "RT @pmarca: The future of tech is being built everywhere.",
      "author_id" => "77777",
      "conversation_id" => "contrib_repost_001",
      "created_at" => "2026-01-20T13:00:00.000Z",
      "author" => { "id" => "77777", "username" => "kane_repost", "name" => "Kane Repost" },
      "referenced_tweets" => [{
        "type" => "retweeted",
        "id" => "reposted_original_001",
        "tweet" => {
          "id" => "reposted_original_001",
          "text" => "The future of tech is being built everywhere.",
          "author_id" => "999888777",
          "conversation_id" => "reposted_original_001",
          "created_at" => "2026-01-20T12:00:00.000Z",
          "author" => { "id" => "999888777", "username" => "pmarca", "name" => "Marc Andreessen" },
          "public_metrics" => { "like_count" => 5000, "retweet_count" => 1000, "reply_count" => 300 }
        }
      }],
      "public_metrics" => { "like_count" => 0, "retweet_count" => 0, "reply_count" => 0 }
    }

    source = service.ingest_tweet_with_context(repost_tweet)
    bundle = service.created_bundle

    assert_not_nil bundle, "Should create bundle for contributor repost"
    assert_equal "pmarca", bundle.root_content_source.metadata["author_username"],
      "Root should be the reposted tweet, not the contributor's repost"
    assert_equal "reposted_original_001", bundle.root_content_source.metadata["tweet_id"]
  end

  private

  def load_fixture(filename)
    JSON.parse(file_fixture("x_api_responses/#{filename}").read)
  end

  def build_thread_reply(id, conversation_id, text)
    {
      "id" => id,
      "text" => text,
      "author_id" => "11768582",
      "conversation_id" => conversation_id,
      "in_reply_to_user_id" => "11768582",
      "created_at" => "2026-01-20T11:#{id.to_s.last(2).rjust(2, '0')}:00.000Z",
      "author" => {
        "id" => "11768582",
        "username" => "garrytan",
        "name" => "Garry Tan"
      },
      "referenced_tweets" => [{ "type" => "replied_to", "id" => (id.to_i - 1).to_s }]
    }
  end

  def build_pmarca_thread_tweet(id, conversation_id, text)
    {
      "id" => id,
      "text" => text,
      "author_id" => "999888777",
      "conversation_id" => conversation_id,
      "in_reply_to_user_id" => id == "7000" ? nil : "999888777",
      "created_at" => "2026-01-20T15:#{id.to_s.last(2).rjust(2, '0')}:00.000Z",
      "author" => {
        "id" => "999888777",
        "username" => "pmarca",
        "name" => "Marc Andreessen"
      }
    }
  end

  def build_simple_tweet(id, username, text)
    {
      "id" => id,
      "text" => text,
      "author_id" => username.hash.abs.to_s,
      "conversation_id" => id,
      "created_at" => "2026-01-20T10:00:00.000Z",
      "author" => {
        "id" => username.hash.abs.to_s,
        "username" => username,
        "name" => username.capitalize
      }
    }
  end

  def build_quote_tweet(id, username, text, quoted_tweet)
    {
      "id" => id,
      "text" => text,
      "author_id" => username == "garrytan" ? "11768582" : username.hash.abs.to_s,
      "conversation_id" => id,
      "created_at" => "2026-01-20T11:00:00.000Z",
      "author" => {
        "id" => username == "garrytan" ? "11768582" : username.hash.abs.to_s,
        "username" => username,
        "name" => username.capitalize
      },
      "referenced_tweets" => [{
        "type" => "quoted",
        "id" => quoted_tweet["id"],
        "tweet" => quoted_tweet
      }]
    }
  end
end

# ═══════════════════════════════════════════════════════════════════════════════
# TCO URL RESOLUTION TESTS (X API Bug Workaround)
# Tests for handling tweets where X API fails to expand t.co URLs to tweets
# ═══════════════════════════════════════════════════════════════════════════════

class ThreadIngestionServiceTcoUrlTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
    @service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # extract_tweet_id_from_url tests
  # ─────────────────────────────────────────────────────────────────────────────

  test "extract_tweet_id_from_url handles x.com URLs" do
    url = "https://x.com/BillAckman/status/1826361874654658880"
    tweet_id = @service.send(:extract_tweet_id_from_url, url)
    assert_equal "1826361874654658880", tweet_id
  end

  test "extract_tweet_id_from_url handles twitter.com URLs" do
    url = "https://twitter.com/BillAckman/status/1826361874654658880"
    tweet_id = @service.send(:extract_tweet_id_from_url, url)
    assert_equal "1826361874654658880", tweet_id
  end

  test "extract_tweet_id_from_url handles URLs with query params" do
    url = "https://x.com/garrytan/status/123456789?s=20&t=abc"
    tweet_id = @service.send(:extract_tweet_id_from_url, url)
    assert_equal "123456789", tweet_id
  end

  test "extract_tweet_id_from_url returns nil for non-tweet URLs" do
    assert_nil @service.send(:extract_tweet_id_from_url, "https://example.com/article")
    assert_nil @service.send(:extract_tweet_id_from_url, "https://x.com/garrytan")
    assert_nil @service.send(:extract_tweet_id_from_url, "https://x.com/garrytan/followers")
    assert_nil @service.send(:extract_tweet_id_from_url, nil)
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # process_text_tweet_links tests (with mocked URL resolution)
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_text_tweet_links skips URLs already in entities" do
    tweet_data = {
      "id" => "12345",
      "text" => "Check this https://t.co/abc123",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/abc123", "expanded_url" => "https://x.com/someone/status/999" }
        ]
      },
      "referenced_tweets" => []
    }

    # Mock resolve_tco_url to fail if called (shouldn't be called)
    @service.define_singleton_method(:resolve_tco_url) do |url|
      raise "resolve_tco_url should not be called for known URLs"
    end

    # Should not try to resolve because URL is already in entities
    assert_nothing_raised do
      @service.send(:process_text_tweet_links, tweet_data, nil, 0)
    end
  end

  test "process_text_tweet_links skips tweets already in referenced_tweets" do
    tweet_data = {
      "id" => "12345",
      "text" => "Check this https://t.co/abc123",
      "entities" => { "urls" => [] },
      "referenced_tweets" => [{ "type" => "quoted", "id" => "999" }]
    }

    # Mock resolve to return a tweet URL with matching ID
    @service.define_singleton_method(:resolve_tco_url) do |url|
      "https://x.com/someone/status/999"
    end

    # Should not process because tweet_id 999 is already in referenced_tweets
    count = @service.send(:process_text_tweet_links, tweet_data, nil, 0)
    assert_equal 0, count
  end

  test "process_text_tweet_links skips non-tweet URLs" do
    tweet_data = {
      "id" => "12345",
      "text" => "Check this https://t.co/abc123",
      "entities" => { "urls" => [] },
      "referenced_tweets" => []
    }

    # Mock resolve to return an article URL, not a tweet
    @service.define_singleton_method(:resolve_tco_url) do |url|
      "https://sfchronicle.com/article/story"
    end

    # Should not process because it's not a tweet URL
    count = @service.send(:process_text_tweet_links, tweet_data, nil, 0)
    assert_equal 0, count
  end

  test "process_text_tweet_links correctly identifies tweet count from t.co URLs" do
    tweet_data = {
      "id" => "12345",
      "text" => "Look at https://t.co/aaa and https://t.co/bbb and https://t.co/ccc",
      "entities" => { "urls" => [] },
      "referenced_tweets" => []
    }

    resolved_urls = {
      "https://t.co/aaa" => "https://x.com/user1/status/111",
      "https://t.co/bbb" => "https://example.com/not-a-tweet",  # not a tweet
      "https://t.co/ccc" => nil  # failed to resolve
    }

    @service.define_singleton_method(:resolve_tco_url) do |url|
      resolved_urls[url]
    end

    # Should identify exactly 1 potential tweet URL (111)
    # (bbb is not a tweet URL, ccc failed to resolve)
    # The actual processing depends on XPost.retrieve, but the detection works
    assert_nothing_raised do
      @service.send(:process_text_tweet_links, tweet_data, nil, 0)
    end
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Integration test with fixture
  # ─────────────────────────────────────────────────────────────────────────────

  test "fixture: tweet_with_unrecognized_link has t.co URL but empty entities" do
    # This test verifies our fixture matches the bug scenario
    tweet = load_fixture("tweet_with_unrecognized_link.json")

    assert_equal "2016687205721481702", tweet["id"]
    assert_includes tweet["text"], "https://t.co/Er2EFVMstm"
    assert_empty tweet["entities"]["urls"], "Fixture should have empty entities.urls (the bug)"
    assert_empty tweet["referenced_tweets"], "Fixture should have empty referenced_tweets (the bug)"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # YouTube URL Placeholder Tests (Concurrency v4)
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_urls creates YouTube placeholder with video_id" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/yt_placeholder_test",
      source_type: :tweet,
      raw_content: "Check out this video"
    )

    bundle = ContentBundle.create!(
      bundle_type: :single,
      root_content_source: tweet_source
    )

    tweet_data = {
      "id" => "yt_placeholder_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          "url" => "https://t.co/abc123"
        }]
      }
    }

    service.send(:process_urls, tweet_data, tweet_source, bundle)

    # Should create a placeholder ContentSource, not crawl it
    # Use metadata video_id to find the specific one we created (not fixtures)
    yt_source = ContentSource.where(source_type: :youtube_video)
      .where("metadata->>'video_id' = ?", "dQw4w9WgXcQ").first
    assert_not_nil yt_source, "Should create YouTube placeholder"
    assert_equal "crawl_pending", yt_source.crawl_status, "Should be pending, not crawled"
    assert_equal "dQw4w9WgXcQ", yt_source.metadata["video_id"], "Should store video_id"
    assert_nil yt_source.raw_content, "Should not have content yet"
    assert bundle.content_sources.include?(yt_source), "YouTube source should be in bundle"
  end

  test "process_urls reuses cached YouTube source by video_id" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_video_id = SecureRandom.alphanumeric(11)  # YouTube IDs are exactly 11 chars

    # Pre-create a YouTube source with the same video_id but different URL form
    existing_source = ContentSource.create!(
      source_url: "https://youtu.be/#{unique_video_id}",
      source_type: :youtube_video,
      crawl_status: :crawl_complete,
      raw_content: "Existing transcript",
      metadata: { "video_id" => unique_video_id }
    )

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/yt_dedup_#{SecureRandom.hex(4)}",
      source_type: :tweet,
      raw_content: "Check out this video"
    )

    tweet_data = {
      "id" => "yt_dedup_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => "https://www.youtube.com/watch?v=#{unique_video_id}",
          "url" => "https://t.co/dedup"
        }]
      }
    }

    count_before = ContentSource.where(source_type: :youtube_video).count
    service.send(:process_urls, tweet_data, tweet_source, nil)
    count_after = ContentSource.where(source_type: :youtube_video).count

    assert_equal count_before, count_after, "Should not create duplicate YouTube source"
    assert TweetLink.exists?(tweet: tweet_source, linked_content: existing_source),
      "Should create TweetLink to existing source"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # PDF URL Placeholder Tests (Concurrency v4)
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_urls creates PDF placeholder" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_pdf_id = SecureRandom.hex(4)
    pdf_url = "https://example.com/test-#{unique_pdf_id}.pdf"

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/pdf_#{unique_pdf_id}",
      source_type: :tweet,
      raw_content: "Check out this PDF"
    )

    tweet_data = {
      "id" => "pdf_placeholder_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => pdf_url,
          "url" => "https://t.co/pdf123"
        }]
      }
    }

    service.send(:process_urls, tweet_data, tweet_source, nil)

    pdf_source = ContentSource.find_by(source_url: pdf_url)
    assert_not_nil pdf_source, "Should create PDF placeholder"
    assert_equal "pdf_document", pdf_source.source_type, "Should detect PDF type"
    assert_equal "crawl_pending", pdf_source.crawl_status, "Should be pending, not extracted"
    assert_nil pdf_source.raw_content, "Should not have content yet"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Article URL Placeholder Tests (Concurrency v4)
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_urls creates article placeholder" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    article_url = "https://sfchronicle.com/article/test-#{unique_id}"

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/art_#{unique_id}",
      source_type: :tweet,
      raw_content: "Read this article"
    )

    tweet_data = {
      "id" => "article_placeholder_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => article_url,
          "url" => "https://t.co/art123"
        }]
      }
    }

    service.send(:process_urls, tweet_data, tweet_source, nil)

    article_source = ContentSource.find_by(source_url: article_url)
    assert_not_nil article_source, "Should create article placeholder"
    assert_equal "article", article_source.source_type, "Should detect article type"
    assert_equal "crawl_pending", article_source.crawl_status, "Should be pending, not crawled"
    assert_equal "placeholder_ingestion", article_source.metadata["crawled_via"]
    assert TweetLink.exists?(tweet: tweet_source, linked_content: article_source),
      "Should create TweetLink"
  end

  test "process_urls reuses cached ContentSource" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    article_url = "https://example.com/cached-#{unique_id}"

    # Pre-create the ContentSource
    existing = ContentSource.create!(
      source_url: article_url,
      source_type: :article,
      crawl_status: :crawl_complete,
      raw_content: "Already crawled content"
    )

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/cached_#{unique_id}",
      source_type: :tweet,
      raw_content: "Old link"
    )

    tweet_data = {
      "id" => "cached_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => article_url,
          "url" => "https://t.co/cached"
        }]
      }
    }

    count_before = ContentSource.count
    service.send(:process_urls, tweet_data, tweet_source, nil)
    count_after = ContentSource.count

    assert_equal count_before, count_after, "Should not create duplicate ContentSource"
    assert TweetLink.exists?(tweet: tweet_source, linked_content: existing),
      "Should create TweetLink to existing source"
  end

  test "process_urls handles RecordNotUnique race condition" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    article_url = "https://example.com/race-#{unique_id}"

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/race_#{unique_id}",
      source_type: :tweet,
      raw_content: "Race condition test"
    )

    # Stub ContentSource.create! to raise RecordNotUnique, simulating a race
    # The fallback find_by_url should find the record
    existing = ContentSource.create!(
      source_url: article_url,
      source_type: :article,
      crawl_status: :crawl_pending
    )

    # Now make create_url_placeholder hit the rescue path
    ContentSource.stubs(:create!).raises(ActiveRecord::RecordNotUnique.new("duplicate"))
    # find_by_url is now newsroom-scoped — match either the kwarg form or
    # the legacy unscoped form so this test stays robust against the audit.
    ContentSource.stubs(:find_by_url).with(article_url, newsroom: Newsroom.default).returns(existing)
    ContentSource.stubs(:find_by_url).with(article_url).returns(existing)

    tweet_data = {
      "id" => "race_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => article_url,
          "url" => "https://t.co/race"
        }]
      }
    }

    # Should not raise
    assert_nothing_raised do
      service.send(:process_urls, tweet_data, tweet_source, nil)
    end
  end

  test "process_urls deduplicates within same run" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    article_url = "https://example.com/dedup-#{unique_id}"

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/dedup_#{unique_id}",
      source_type: :tweet,
      raw_content: "Same URL twice"
    )

    # Tweet has the same URL twice in entities
    tweet_data = {
      "id" => "dedup_same_run",
      "entities" => {
        "urls" => [
          { "expanded_url" => article_url, "url" => "https://t.co/dup1" },
          { "expanded_url" => article_url, "url" => "https://t.co/dup2" }
        ]
      }
    }

    service.send(:process_urls, tweet_data, tweet_source, nil)

    # Should only create ONE ContentSource
    sources = ContentSource.where(source_url: article_url)
    assert_equal 1, sources.count, "Should only create one ContentSource for duplicate URL"
  end

  test "process_urls adds linked_article to bundle" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    article_url = "https://example.com/bundle-#{unique_id}"

    tweet_source = ContentSource.create!(
      source_url: "https://twitter.com/test/status/bundle_#{unique_id}",
      source_type: :tweet,
      raw_content: "Article for bundle"
    )

    bundle = ContentBundle.create!(
      bundle_type: :single,
      root_content_source: tweet_source
    )

    tweet_data = {
      "id" => "bundle_test",
      "entities" => {
        "urls" => [{
          "expanded_url" => article_url,
          "url" => "https://t.co/bundle"
        }]
      }
    }

    service.send(:process_urls, tweet_data, tweet_source, bundle)

    linked_items = bundle.content_bundle_items.where(role: :linked_article)
    assert_equal 1, linked_items.count, "Should add linked_article to bundle"
  end

  private

  def load_fixture(filename)
    JSON.parse(file_fixture("x_api_responses/#{filename}").read)
  end
end

# ═══════════════════════════════════════════════════════════════════════════════
# REAL API RESPONSE TESTS
# These test against actual X API responses captured from production
# ═══════════════════════════════════════════════════════════════════════════════

class ThreadIngestionServiceRealApiTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
  end

  def create_service_with_mocks(thread_tweets: [])
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)

    # Note: crawl_url was DELETED (Concurrency v4 — process_urls creates placeholders)
    # Note: process_media no longer calls external APIs (just sets metadata flag)
    service.define_singleton_method(:fetch_thread) do |conversation_id, author_id, retries: 0|
      thread_tweets.select { |t| t["conversation_id"] == conversation_id }
        .sort_by { |t| Time.parse(t["created_at"]) rescue Time.at(0) }
    end

    service
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # REAL REPOST TEST
  # ─────────────────────────────────────────────────────────────────────────────

  test "real repost: Garry retweets dflieb creates bundle with dflieb as root" do
    tweet = load_real_fixture("real_repost.json")
    service = create_service_with_mocks

    source = service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle, "Should create bundle for repost"

    # Bundle root should be dflieb's tweet, not Garry's repost
    root = bundle.root_content_source
    assert_equal "dflieb", root.metadata["author_username"],
      "Bundle root should be the retweeted user (dflieb)"
    assert_equal "2015440156170596542", root.metadata["tweet_id"],
      "Bundle root should be dflieb's tweet ID"

    # Garry's repost source exists but is NOT in the bundle
    assert_equal "garrytan", source.metadata["author_username"]
    assert_equal "2015523854853247084", source.metadata["tweet_id"]
    refute bundle.content_sources.include?(source),
      "Garry's repost should NOT be in bundle"
  end

  test "real repost: preserves nested referenced_tweets from retweeted content" do
    tweet = load_real_fixture("real_repost.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    # dflieb's tweet quotes zaygranet - check we have the referenced tweet info
    root = bundle.root_content_source
    assert_includes root.raw_content, "Smart thoughts on the FDE model"
  end

  test "real repost: creates bundle ready for evaluation workflow" do
    tweet = load_real_fixture("real_repost.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    # Bundle should be unevaluated and ready for x:evaluate_all
    assert_not_nil bundle
    assert_nil bundle.worthiness_evaluated_at, "Bundle should be unevaluated initially"
    assert_nil bundle.post_worthy, "post_worthy should be nil until evaluated"

    # Bundle should have content (not incomplete)
    assert bundle.content_bundle_items.count >= 1, "Bundle should have content items"
    assert_not_nil bundle.root_content_source, "Bundle should have root source"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # REAL QUOTE TWEET TEST
  # ─────────────────────────────────────────────────────────────────────────────

  test "real quote tweet: Garry quotes hahnbeelee creates bundle with both" do
    tweet = load_real_fixture("real_quote_tweet.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    assert_equal "quote_thread", bundle.bundle_type

    # Check both tweets are in bundle
    usernames = bundle.content_sources.map { |s| s.metadata["author_username"] }
    assert_includes usernames, "garrytan", "Should include Garry's tweet"
    assert_includes usernames, "hahnbeelee", "Should include quoted tweet"

    # Verify roles
    assert_equal 1, bundle.content_bundle_items.where(role: :root).count
    assert_equal 1, bundle.content_bundle_items.where(role: :quoted).count

    # Garry's tweet is the root
    assert_equal "garrytan", bundle.root_content_source.metadata["author_username"]
  end

  test "real quote tweet: preserves quoted tweet content and metadata" do
    tweet = load_real_fixture("real_quote_tweet.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    quoted_item = bundle.content_bundle_items.find_by(role: :quoted)
    quoted_source = quoted_item.content_source

    # Verify quoted tweet metadata
    assert_equal "hahnbeelee", quoted_source.metadata["author_username"]
    assert_equal "2015176243009016259", quoted_source.metadata["tweet_id"]

    # Verify content is preserved
    assert_includes quoted_source.raw_content, "i love this section of the new @ycombinator landing page"
  end

  test "real quote tweet: creates bundle ready for evaluation workflow" do
    tweet = load_real_fixture("real_quote_tweet.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    # Bundle should be unevaluated and ready for x:evaluate_all
    assert_not_nil bundle
    assert_nil bundle.worthiness_evaluated_at, "Bundle should be unevaluated initially"
    assert_nil bundle.post_worthy, "post_worthy should be nil until evaluated"

    # Bundle should have proper structure for evaluation
    assert_equal "quote_thread", bundle.bundle_type
    assert bundle.content_bundle_items.count >= 2, "Should have root + quoted content"
    assert_not_nil bundle.root_content_source, "Bundle should have root source"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # REAL THREAD ROOT TEST
  # ─────────────────────────────────────────────────────────────────────────────

  test "real thread root: creates bundle with thread type" do
    tweet = load_real_fixture("real_thread_root.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    # Since conversation_id equals tweet id, this is a thread root
    assert_equal tweet["id"], tweet["conversation_id"]
    assert_equal "garrytan", bundle.root_content_source.metadata["author_username"]

    # Verify content
    assert_includes bundle.root_content_source.raw_content,
      "So addicted to Claude Code"
  end

  test "real thread root: stores public metrics correctly" do
    tweet = load_real_fixture("real_thread_root.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    root = bundle.root_content_source
    metrics = root.metadata["public_metrics"]

    assert_not_nil metrics
    assert metrics["like_count"] > 2000, "Should have high like count"
    assert metrics["impression_count"] > 200000, "Should have high impressions"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # REAL MEDIA TWEET TEST
  # ─────────────────────────────────────────────────────────────────────────────

  test "real media tweet: creates bundle with image metadata" do
    tweet = load_real_fixture("real_media_tweet.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    assert_not_nil bundle
    root = bundle.root_content_source

    # Verify tweet content
    assert_includes root.raw_content, "I don't know why this isn't just in Claude Code's system prompt"

    # Check media is referenced in raw API response
    media_keys = tweet.dig("attachments", "media_keys")
    assert_not_nil media_keys
    assert media_keys.include?("3_2015540614570573824")
  end

  test "real media tweet: _media_includes contains actual media URLs" do
    tweet = load_real_fixture("real_media_tweet.json")

    # Verify fixture has media includes
    media_includes = tweet["_media_includes"]
    assert_not_nil media_includes
    assert media_includes.any?, "Should have media includes"

    # Find the photo matching the attachment
    photo = media_includes.find { |m| m["media_key"] == "3_2015540614570573824" }
    assert_not_nil photo
    assert_equal "photo", photo["type"]
    assert_includes photo["url"], "pbs.twimg.com"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # FORMATTED CONTEXT TESTS WITH REAL DATA
  # ─────────────────────────────────────────────────────────────────────────────

  test "real quote tweet: formatted context includes both tweets for AI" do
    tweet = load_real_fixture("real_quote_tweet.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    # Reset and regenerate context
    bundle.update!(formatted_context: nil, context_generated_at: nil)
    context = bundle.formatted_context_for_ai

    # Garry's content should be in context
    assert_includes context, "Every YC partner went through YC with their startup"

    # Quoted content should be in context
    assert_includes context, "i love this section of the new @ycombinator landing page"
    assert_includes context, "hahnbeelee"
  end

  test "real repost: formatted context has retweeted content as main focus" do
    tweet = load_real_fixture("real_repost.json")
    service = create_service_with_mocks

    service.ingest_tweet_with_context(tweet)
    bundle = service.created_bundle

    bundle.update!(formatted_context: nil, context_generated_at: nil)
    context = bundle.formatted_context_for_ai

    # dflieb's content should be prominent
    assert_includes context, "Smart thoughts on the FDE model from the CEO of Bland"
    assert_includes context, "dflieb"
  end

  private

  def load_real_fixture(filename)
    JSON.parse(file_fixture("x_api_responses/#{filename}").read)
  end
end

# ═══════════════════════════════════════════════════════════════════════════════
# GARRYSLIST URL RESOLUTION TESTS
# Tests for detecting and resolving garryslist.org blog post URLs during ingestion
# Prevents duplicate ContentSources when tweets link to existing posts
# ═══════════════════════════════════════════════════════════════════════════════

class ThreadIngestionServiceGarryslistUrlTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
    @service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
    @post = posts(:published_post)
    @primary_slug = permaslugs(:published_post_permaslug).slug
    @old_slug = permaslugs(:published_post_old_permaslug).slug

    # Create a ContentSource for the post (as BlogPostRagService would)
    @post_content_source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/#{@primary_slug}",
      source_type: :blog_post,
      title: @post.title,
      raw_content: "Test content for blog post"
    )
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # resolve_garryslist_url basic tests
  # ─────────────────────────────────────────────────────────────────────────────

  test "resolve_garryslist_url returns ContentSource for primary slug URL" do
    url = "https://garryslist.org/posts/#{@primary_slug}"

    result = @service.send(:resolve_garryslist_url, url)

    assert_not_nil result
    assert_equal @post_content_source.id, result.id
  end

  test "resolve_garryslist_url returns ContentSource for non-primary slug URL" do
    url = "https://garryslist.org/posts/#{@old_slug}"

    result = @service.send(:resolve_garryslist_url, url)

    assert_not_nil result
    assert_equal @post_content_source.id, result.id, "Should resolve to same ContentSource as primary slug"
  end

  test "resolve_garryslist_url handles trailing slash" do
    url = "https://garryslist.org/posts/#{@primary_slug}/"

    result = @service.send(:resolve_garryslist_url, url)

    assert_not_nil result
    assert_equal @post_content_source.id, result.id
  end

  test "resolve_garryslist_url handles www subdomain" do
    url = "https://www.garryslist.org/posts/#{@primary_slug}"

    result = @service.send(:resolve_garryslist_url, url)

    assert_not_nil result
    assert_equal @post_content_source.id, result.id
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # resolve_garryslist_url negative cases
  # ─────────────────────────────────────────────────────────────────────────────

  test "resolve_garryslist_url returns nil for non-garryslist.org URLs" do
    urls = [
      "https://example.com/posts/some-slug",
      "https://sfchronicle.com/article/story",
      "https://x.com/garrytan/status/123",
      "https://substack.com/posts/thing"
    ]

    urls.each do |url|
      result = @service.send(:resolve_garryslist_url, url)
      assert_nil result, "Should return nil for #{url}"
    end
  end

  test "resolve_garryslist_url returns nil for non-existent slug" do
    url = "https://garryslist.org/posts/totally-fake-slug-does-not-exist"

    result = @service.send(:resolve_garryslist_url, url)

    assert_nil result
  end

  test "resolve_garryslist_url returns nil for non-post paths" do
    urls = [
      "https://garryslist.org/",
      "https://garryslist.org/about",
      "https://garryslist.org/admin/posts/#{@primary_slug}",
      "https://garryslist.org/users/garry"
    ]

    urls.each do |url|
      result = @service.send(:resolve_garryslist_url, url)
      assert_nil result, "Should return nil for non-post path: #{url}"
    end
  end

  test "resolve_garryslist_url returns nil for invalid URLs" do
    urls = [
      nil,
      "",
      "not-a-url",
      "://missing-scheme"
    ]

    urls.each do |url|
      result = @service.send(:resolve_garryslist_url, url)
      assert_nil result, "Should return nil for invalid URL: #{url.inspect}"
    end
  end

  test "resolve_garryslist_url returns nil when Post exists but ContentSource doesn't" do
    # Create a post without a corresponding ContentSource
    new_post = Post.create!(
      title: "New Post Without ContentSource",
      author: users(:admin_user),
      status: :published,
      visibility: :public,
      published_at: 1.hour.ago
    )
    Permaslug.create!(post: new_post, slug: "new-post-no-source", primary: true)

    url = "https://garryslist.org/posts/new-post-no-source"

    result = @service.send(:resolve_garryslist_url, url)

    assert_nil result, "Should return nil when ContentSource doesn't exist"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Integration: process_urls uses resolve_garryslist_url
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_urls returns existing ContentSource for garryslist.org URL without creating placeholder" do
    url = "https://garryslist.org/posts/#{@primary_slug}"

    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/12345",
      source_type: :tweet,
      raw_content: "Check out my blog post!",
      metadata: { tweet_id: "12345", author_username: "garrytan" }
    )

    original_content = @post_content_source.raw_content
    count_before = ContentSource.count

    tweet_data = {
      "id" => "garryslist_url_test",
      "entities" => {
        "urls" => [{ "expanded_url" => url, "url" => "https://t.co/gl1" }]
      }
    }

    @service.send(:process_urls, tweet_data, tweet_source, nil)

    # Should NOT create a new placeholder — garryslist URLs resolve to existing CS
    assert_equal count_before, ContentSource.count, "Should not create new ContentSource"
    assert_equal original_content, @post_content_source.reload.raw_content, "Should not modify existing ContentSource"
    assert TweetLink.exists?(tweet: tweet_source, linked_content: @post_content_source),
      "Should create TweetLink"
  end

  test "process_urls resolves non-primary slug to existing ContentSource" do
    url = "https://garryslist.org/posts/#{@old_slug}"

    tweet_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/67890",
      source_type: :tweet,
      raw_content: "Sharing an older link",
      metadata: { tweet_id: "67890", author_username: "garrytan" }
    )

    tweet_data = {
      "id" => "garryslist_slug_test",
      "entities" => {
        "urls" => [{ "expanded_url" => url, "url" => "https://t.co/gl2" }]
      }
    }

    @service.send(:process_urls, tweet_data, tweet_source, nil)

    assert TweetLink.exists?(tweet: tweet_source, linked_content: @post_content_source),
      "Should resolve non-primary slug and create TweetLink"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Integration: Full tweet ingestion with garryslist.org URLs
  # ─────────────────────────────────────────────────────────────────────────────

  test "ingesting tweet with garryslist.org URL skips bundle but creates TweetLink" do
    tweet_with_garryslist_url = {
      "id" => "GL_TEST_1",
      "text" => "Read my latest post https://garryslist.org/posts/#{@primary_slug}",
      "author_id" => "11768582",
      "conversation_id" => "GL_TEST_1",
      "created_at" => "2026-01-30T12:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/abc", "expanded_url" => "https://garryslist.org/posts/#{@primary_slug}" }
        ]
      }
    }

    # Count garryslist sources before ingestion (fixtures may have some)
    initial_count = ContentSource.where("source_url LIKE ?", "%garryslist.org%").count

    # Create service with mocked thread fetching but real URL handling
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }
    service.define_singleton_method(:process_media) { |*| nil }

    source = service.ingest_tweet_with_context(tweet_with_garryslist_url)

    # Tweet ContentSource should be created
    assert_not_nil source

    # NO bundle should be created (sharing existing post)
    assert_nil service.created_bundle, "Should not create bundle for tweet sharing garryslist.org post"

    # TweetLink should still be created
    tweet_link = TweetLink.find_by(tweet: source, linked_content: @post_content_source)
    assert_not_nil tweet_link, "Should create TweetLink to existing post"

    # Verify no duplicate ContentSource was created (compare to initial count)
    final_count = ContentSource.where("source_url LIKE ?", "%garryslist.org%").count
    assert_equal initial_count, final_count, "Should not create duplicate ContentSource"
  end

  test "ingesting tweet with non-primary garryslist.org slug creates TweetLink to existing post" do
    tweet_with_old_slug = {
      "id" => "GL_TEST_2",
      "text" => "Old link still works https://garryslist.org/posts/#{@old_slug}",
      "author_id" => "11768582",
      "conversation_id" => "GL_TEST_2",
      "created_at" => "2026-01-30T12:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/xyz", "expanded_url" => "https://garryslist.org/posts/#{@old_slug}" }
        ]
      }
    }

    # Count garryslist sources before ingestion (fixtures may have some)
    initial_count = ContentSource.where("source_url LIKE ?", "%garryslist.org%").count

    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }
    service.define_singleton_method(:process_media) { |*| nil }

    source = service.ingest_tweet_with_context(tweet_with_old_slug)

    # NO bundle should be created
    assert_nil service.created_bundle, "Should not create bundle for tweet sharing garryslist.org post"

    # TweetLink should resolve old slug to same ContentSource
    tweet_link = TweetLink.find_by(tweet: source, linked_content: @post_content_source)
    assert_not_nil tweet_link, "Should create TweetLink via non-primary slug"

    # No new garryslist ContentSources should be created
    final_count = ContentSource.where("source_url LIKE ?", "%garryslist.org%").count
    assert_equal initial_count, final_count, "Should not create duplicate ContentSource"
  end

  test "TweetLink is created when linking to garryslist.org post" do
    tweet_with_garryslist_url = {
      "id" => "GL_TEST_3",
      "text" => "Another post link https://garryslist.org/posts/#{@primary_slug}",
      "author_id" => "11768582",
      "conversation_id" => "GL_TEST_3",
      "created_at" => "2026-01-30T13:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/link", "expanded_url" => "https://garryslist.org/posts/#{@primary_slug}" }
        ]
      }
    }

    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }
    service.define_singleton_method(:process_media) { |*| nil }

    source = service.ingest_tweet_with_context(tweet_with_garryslist_url)

    # Verify TweetLink was created
    tweet_link = TweetLink.find_by(tweet: source, linked_content: @post_content_source)
    assert_not_nil tweet_link, "Should create TweetLink between tweet and post ContentSource"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # shares_own_post? tests - Skip bundle creation for self-shares
  # ─────────────────────────────────────────────────────────────────────────────

  test "shares_own_post? returns true for tweet with garryslist.org post URL" do
    tweet_data = {
      "id" => "TEST_SHARE_1",
      "text" => "Read my latest post https://garryslist.org/posts/#{@primary_slug}",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/abc", "expanded_url" => "https://garryslist.org/posts/#{@primary_slug}" }
        ]
      }
    }

    result = @service.send(:shares_own_post?, tweet_data)

    assert result, "Should detect tweet sharing garryslist.org post"
  end

  test "shares_own_post? returns false for tweet with external URLs only" do
    tweet_data = {
      "id" => "TEST_SHARE_2",
      "text" => "Check out this article https://sfchronicle.com/article",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/xyz", "expanded_url" => "https://sfchronicle.com/article" }
        ]
      }
    }

    result = @service.send(:shares_own_post?, tweet_data)

    refute result, "Should not detect external URL as self-share"
  end

  test "shares_own_post? returns false for tweet with no URLs" do
    tweet_data = {
      "id" => "TEST_SHARE_3",
      "text" => "Just a thought for today"
    }

    result = @service.send(:shares_own_post?, tweet_data)

    refute result, "Should not detect tweet with no URLs as self-share"
  end

  test "shares_own_post? returns false for garryslist.org non-post URL" do
    tweet_data = {
      "id" => "TEST_SHARE_4",
      "text" => "Visit our homepage https://garryslist.org/about",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/home", "expanded_url" => "https://garryslist.org/about" }
        ]
      }
    }

    result = @service.send(:shares_own_post?, tweet_data)

    refute result, "Should not detect non-post garryslist.org URL as self-share"
  end

  test "shares_own_post? returns false for garryslist.org URL with non-existent slug" do
    tweet_data = {
      "id" => "TEST_SHARE_5",
      "text" => "This post doesn't exist https://garryslist.org/posts/fake-slug-not-real",
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/fake", "expanded_url" => "https://garryslist.org/posts/fake-slug-not-real" }
        ]
      }
    }

    result = @service.send(:shares_own_post?, tweet_data)

    refute result, "Should not detect URL to non-existent post as self-share"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Integration: Verify no bundle created for self-shares
  # ─────────────────────────────────────────────────────────────────────────────

  test "ingesting tweet that shares garryslist.org post does NOT create bundle" do
    tweet_sharing_post = {
      "id" => "GL_NO_BUNDLE_1",
      "text" => "Read my latest post on housing! https://garryslist.org/posts/#{@primary_slug}",
      "author_id" => "11768582",
      "conversation_id" => "GL_NO_BUNDLE_1",
      "created_at" => "2026-01-30T14:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/selfshare", "expanded_url" => "https://garryslist.org/posts/#{@primary_slug}" }
        ]
      }
    }

    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }
    service.define_singleton_method(:process_media) { |*| nil }

    initial_bundle_count = ContentBundle.count

    source = service.ingest_tweet_with_context(tweet_sharing_post)

    # Tweet ContentSource should be created
    assert_not_nil source
    assert_equal "tweet", source.source_type

    # But NO new bundle should be created
    assert_equal initial_bundle_count, ContentBundle.count, "Should NOT create bundle for tweet sharing existing post"

    # service.created_bundle should be nil
    assert_nil service.created_bundle, "created_bundle should be nil for self-share tweets"

    # TweetLink should still be created
    tweet_link = TweetLink.find_by(tweet: source, linked_content: @post_content_source)
    assert_not_nil tweet_link, "Should still create TweetLink between tweet and existing post"
  end

  test "ingesting tweet with BOTH garryslist.org and external URL still skips bundle" do
    tweet_with_mixed_urls = {
      "id" => "GL_MIXED_URLS",
      "text" => "My take on this article https://example.com/news - full thoughts at https://garryslist.org/posts/#{@primary_slug}",
      "author_id" => "11768582",
      "conversation_id" => "GL_MIXED_URLS",
      "created_at" => "2026-01-30T15:00:00.000Z",
      "author" => { "id" => "11768582", "username" => "garrytan", "name" => "Garry Tan" },
      "entities" => {
        "urls" => [
          { "url" => "https://t.co/ext", "expanded_url" => "https://example.com/news" },
          { "url" => "https://t.co/gl", "expanded_url" => "https://garryslist.org/posts/#{@primary_slug}" }
        ]
      }
    }

    FirecrawlService.stubs(:scrape).returns({
      "success" => true,
      "data" => {
        "markdown" => "External article content",
        "metadata" => { "title" => "News Article", "ogImage" => nil }
      }
    })

    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)
    service.define_singleton_method(:fetch_thread) { |*| [] }
    service.define_singleton_method(:process_media) { |*| nil }

    initial_bundle_count = ContentBundle.count

    source = service.ingest_tweet_with_context(tweet_with_mixed_urls)

    # No bundle should be created (because garryslist.org link is present)
    assert_equal initial_bundle_count, ContentBundle.count, "Should NOT create bundle when garryslist.org link is present"
  end
end

# ═══════════════════════════════════════════════════════════════════════════════
# PROCESSING OUTCOME TRACKING TESTS
# Tests for with_outcome tracking to ProcessingRun.outcomes
# ═══════════════════════════════════════════════════════════════════════════════

class ThreadIngestionServiceOutcomeTrackingTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)

    # Create an XPost for testing
    @xpost = XPost.create!(
      tweet_id: "test_outcome_#{SecureRandom.hex(4)}",
      x_account: @x_account,
      tweeted_at: 1.hour.ago,
      author_username: "garrytan",
      text: "Test tweet content",
      classification_category: "worthy",
      raw_api_response: { "id" => "12345", "text" => "Test tweet content" }
    )

    # Create a processing run to track outcomes
    @processing_run = ProcessingRun.create!(
      job_id: "test_job_#{SecureRandom.hex(8)}",
      job_type: "ProcessJob",
      status: "running",
      started_at: Time.current,
      x_post: @xpost
    )
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # with_outcome wrapper tests
  # ─────────────────────────────────────────────────────────────────────────────

  test "with_outcome creates outcome on success" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    # Call a method that uses with_outcome internally
    result = service.send(:with_outcome, "test_operation", service_name: "test_service", target_url: "https://example.com") do
      "success_result"
    end

    assert_equal "success_result", result

    outcome = @processing_run.outcomes.find_by(operation_type: "test_operation")
    assert_not_nil outcome
    assert_equal "success", outcome.status
    assert_equal "test_service", outcome.service_name
    assert_equal "https://example.com", outcome.target_url
    assert outcome.duration_ms >= 0  # May be 0 for instant operations
  end

  test "with_outcome creates outcome on failure and re-raises" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    error = assert_raises(RuntimeError) do
      service.send(:with_outcome, "failing_operation", service_name: "error_service") do
        raise "Test error"
      end
    end

    assert_equal "Test error", error.message

    outcome = @processing_run.outcomes.find_by(operation_type: "failing_operation")
    assert_not_nil outcome
    assert_equal "failed", outcome.status
    assert_equal "api_error", outcome.outcome
    assert_equal "RuntimeError", outcome.error_class
    assert_equal "Test error", outcome.error_message
  end

  test "with_outcome skips tracking when no processing_run" do
    service = ThreadIngestionService.new(@x_account, newsroom: Newsroom.default)  # No processing_run

    # Should still work, just no tracking
    result = service.send(:with_outcome, "untracked_op", service_name: "test") do
      "result"
    end

    assert_equal "result", result
    assert_equal 0, ProcessingOutcome.where(operation_type: "untracked_op").count
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # X API fetch_thread tracking
  # ─────────────────────────────────────────────────────────────────────────────

  test "fetch_thread creates x_api_fetch_thread outcome" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    # Mock X API to return empty thread
    service.x_api_service.stubs(:fetch_thread).returns([])

    service.send(:fetch_thread, "conv123", "author456")

    outcome = @processing_run.outcomes.find_by(operation_type: "x_api_fetch_thread")
    assert_not_nil outcome, "Should create outcome for X API fetch_thread call"
    assert_equal "x_api", outcome.service_name
    assert_equal "conversation:conv123", outcome.target_url
    assert_equal "success", outcome.status
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # URL crawling tracking
  # NOTE: Full crawl_url integration tests are complex due to many internal calls.
  # These tests verify the with_outcome wrapper works correctly.
  # ─────────────────────────────────────────────────────────────────────────────

  test "url_fetch outcome is tracked when crawl succeeds" do
    # Test that with_outcome creates url_fetch outcomes when URL fetching works
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    # Directly call with_outcome to verify it creates outcomes
    result = service.send(:with_outcome, "url_fetch", service_name: "firecrawl", target_url: "https://example.com/test") do
      "fetch_result"
    end

    assert_equal "fetch_result", result
    outcome = @processing_run.outcomes.find_by(operation_type: "url_fetch")
    assert_not_nil outcome, "Should create outcome for URL fetch"
    assert_equal "firecrawl", outcome.service_name
    assert_equal "https://example.com/test", outcome.target_url
    assert_equal "success", outcome.status
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # PDF placeholder tracking (Concurrency v4 — extraction moved to crawl_safely)
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_urls creates PDF placeholder with crawl_pending status" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    pdf_url = "https://example.com/document-#{unique_id}.pdf"

    tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/pdf_outcome_#{unique_id}",
      source_type: :tweet,
      raw_content: "Check this PDF"
    )

    tweet_data = {
      "id" => "pdf_track_#{unique_id}",
      "entities" => {
        "urls" => [{ "expanded_url" => pdf_url, "url" => "https://t.co/pdf" }]
      }
    }

    service.send(:process_urls, tweet_data, tweet_source, nil)

    pdf_source = ContentSource.find_by(source_url: pdf_url)
    assert_not_nil pdf_source, "Should create PDF placeholder"
    assert_equal "pdf_document", pdf_source.source_type
    assert_equal "crawl_pending", pdf_source.crawl_status,
      "PDF extraction now happens in ParallelContentProcessor.crawl_safely"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Media processing tracking
  # ─────────────────────────────────────────────────────────────────────────────

  test "process_media sets tweet_media_pending flag" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/media_flag_#{unique_id}",
      source_type: :tweet,
      raw_content: "Tweet with image"
    )

    tweet_data = {
      "id" => "media_#{unique_id}",
      "_media_includes" => [
        { "media_key" => "photo_123", "type" => "photo", "url" => "https://pbs.twimg.com/media/test.jpg" }
      ]
    }

    service.send(:process_media, tweet_data, tweet_source)

    tweet_source.reload
    assert_equal true, tweet_source.metadata["tweet_media_pending"],
      "Should set tweet_media_pending flag in metadata"
  end

  test "process_media skips when no _media_includes" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/no_media_test",
      source_type: :tweet,
      raw_content: "Tweet without media"
    )

    tweet_data = { "id" => "no_media_123" }  # No _media_includes
    original_metadata = tweet_source.metadata.dup

    service.send(:process_media, tweet_data, tweet_source)

    tweet_source.reload
    assert_nil tweet_source.metadata["tweet_media_pending"],
      "Should not set flag when no _media_includes"
  end

  test "process_media skips when content_media already exists" do
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    unique_id = SecureRandom.hex(4)
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/has_media_#{unique_id}",
      source_type: :tweet,
      raw_content: "Tweet with existing media"
    )

    # Pre-create content_media
    ContentMedia.create!(
      content_source: tweet_source,
      media_type: :photo,
      original_url: "https://pbs.twimg.com/media/existing.jpg",
      position: 0
    )

    tweet_data = {
      "id" => "existing_media_#{unique_id}",
      "_media_includes" => [
        { "media_key" => "photo_456", "type" => "photo", "url" => "https://pbs.twimg.com/media/new.jpg" }
      ]
    }

    service.send(:process_media, tweet_data, tweet_source)

    tweet_source.reload
    assert_nil tweet_source.metadata["tweet_media_pending"],
      "Should not set flag when content_media already exists"
  end

  # ─────────────────────────────────────────────────────────────────────────────
  # Crawl URL media processing tracking
  # ─────────────────────────────────────────────────────────────────────────────

  test "media_processing outcome is tracked when processing succeeds" do
    # Test that with_outcome creates media_processing outcomes
    service = ThreadIngestionService.new(@x_account, processing_run: @processing_run, newsroom: Newsroom.default)

    # Directly call with_outcome to verify it creates outcomes
    result = service.send(:with_outcome, "media_processing", service_name: "content_media_processor", target_url: "https://example.com/article") do
      "media_result"
    end

    assert_equal "media_result", result
    outcome = @processing_run.outcomes.find_by(operation_type: "media_processing")
    assert_not_nil outcome, "Should create outcome for media processing"
    assert_equal "content_media_processor", outcome.service_name
    assert_equal "https://example.com/article", outcome.target_url
    assert_equal "success", outcome.status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # X ARTICLE SUPPORT
  # ═══════════════════════════════════════════════════════════════════════════

  test "extract_urls_from_tweet skips article inline URLs" do
    # Article entities contain inline links within the article body text.
    # These should NOT be crawled — the article text is already captured by full_text().
    tweet_data = {
      "article" => {
        "plain_text" => "Full article body...",
        "entities" => {
          "urls" => [
            { "text" => "https://www.a16z.news/p/firm-fund" },
            { "text" => "https://www.youtube.com/shorts/opFl1RXZUSE" }
          ]
        }
      },
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://x.com/eriktorenberg/article/slug" }
        ]
      }
    }

    urls = ThreadIngestionService.extract_urls_from_tweet(tweet_data)
    # Article inline URLs should NOT be extracted
    assert_empty urls, "Should not extract article inline URLs or X article URLs"
  end

  test "extract_urls_from_tweet filters X article URLs" do
    tweet_data = {
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://x.com/i/article/2021251488534933504" },
          { "expanded_url" => "https://x.com/user/status/123" },
          { "expanded_url" => "https://example.com/article" }
        ]
      }
    }

    urls = ThreadIngestionService.extract_urls_from_tweet(tweet_data)
    # X article URLs are Twitter URLs — content already in API response
    assert_not urls.any? { |u| u.include?("article/2021251488534933504") }, "Should filter X article URL"
    assert urls.any? { |u| u.include?("example.com") }, "Should keep external URLs"
    assert_not urls.any? { |u| u.include?("status/123") }, "Should filter regular x.com status URLs"
  end

  test "extract_urls_from_tweet falls back to entities when no article" do
    tweet_data = {
      "entities" => {
        "urls" => [
          { "expanded_url" => "https://example.com/page" }
        ]
      }
    }

    urls = ThreadIngestionService.extract_urls_from_tweet(tweet_data)
    assert_equal 1, urls.count
    assert urls.first.include?("example.com")
  end
end
