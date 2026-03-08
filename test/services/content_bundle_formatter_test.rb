require "test_helper"

class ContentBundleFormatterTest < ActiveSupport::TestCase
  setup do
    @garry_tweet = content_sources(:garry_tweet)
  end

  test "formats root tweet with author and engagement" do
    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: @garry_tweet,
      position: 0,
      role: :root
    )

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    assert_equal 1, parsed["root_tweets"].length
    assert_equal "garrytan", parsed["root_tweets"][0]["username"]
    assert_equal @garry_tweet.raw_content, parsed["root_tweets"][0]["content"]
  end

  test "format includes author name and bio for root tweet" do
    source = ContentSource.create!(
      source_url: "https://x.com/minilek/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Important tweet about CS education",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "minilek",
        author_name: "Jelani Nelson",
        author_bio: "Professor and Department Chair @Berkeley_EECS. Amazon Scholar.",
        author_followers: 45200,
        author_verified: true,
        public_metrics: { "like_count" => 500, "retweet_count" => 50 }
      }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    root_tweet = parsed["root_tweets"][0]
    assert_equal "minilek", root_tweet["username"]
    assert_equal "Jelani Nelson", root_tweet["author"]["name"]
    assert_includes root_tweet["author"]["bio"], "Professor and Department Chair @Berkeley_EECS"
    assert_equal 45200, root_tweet["author"]["followers"]
    assert_equal true, root_tweet["author"]["verified"]
    assert_equal 500, root_tweet["engagement"]["likes"]
  end

  test "format includes author info for quoted tweets" do
    root = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Great thread",
      metadata: { tweet_id: SecureRandom.hex(8), author_username: "garrytan" }
    )

    quoted = ContentSource.create!(
      source_url: "https://x.com/elonmusk/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Something about innovation",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "elonmusk",
        author_name: "Elon Musk",
        author_bio: "Mars & Cars",
        author_followers: 180_000_000,
        author_verified: true,
        public_metrics: { "like_count" => 100000 }
      }
    )

    bundle = ContentBundle.create!(root_content_source: root, bundle_type: :quote_thread)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: quoted, position: 1, role: :quoted)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    quoted_content = parsed["quoted_content"][0]
    assert_equal "quoted_tweet", quoted_content["type"]
    assert_equal "elonmusk", quoted_content["username"]
    assert_equal "Elon Musk", quoted_content["author"]["name"]
    assert_equal 180_000_000, quoted_content["author"]["followers"]
  end

  test "format handles missing author info gracefully" do
    source = ContentSource.create!(
      source_url: "https://x.com/someuser/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "A tweet with minimal metadata",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "someuser"
      }
    )
    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    root_tweet = parsed["root_tweets"][0]
    assert_equal "someuser", root_tweet["username"]
    assert_equal "A tweet with minimal metadata", root_tweet["content"]
    # Should not include author block when no author info
    assert_nil root_tweet["author"]
    # Should not crash or include "nil" in JSON
    refute_includes output, "\"nil\""
  end

  test "format falls back to XPost for author info" do
    tweet_id = "test_fallback_#{SecureRandom.hex(8)}"

    # Create XPost with full author info in raw_api_response
    x_post = XPost.create!(
      tweet_id: tweet_id,
      author_username: "professor_x",
      author_id: "123456",
      text: "Mutant rights matter",
      tweeted_at: 1.hour.ago,
      raw_api_response: {
        "id" => tweet_id,
        "author" => {
          "username" => "professor_x",
          "name" => "Charles Xavier",
          "description" => "Founder of Xavier's School for Gifted Youngsters",
          "verified" => true,
          "public_metrics" => { "followers_count" => 500000 }
        }
      }
    )

    # ContentSource without author_name in metadata (only username)
    source = ContentSource.create!(
      source_url: "https://x.com/professor_x/status/#{tweet_id}",
      source_type: :tweet,
      raw_content: "Mutant rights matter",
      metadata: {
        tweet_id: tweet_id,
        author_username: "professor_x"
      }
    )

    bundle = ContentBundle.create!(root_content_source: source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    # Should pull from XPost fallback
    root_tweet = parsed["root_tweets"][0]
    assert_equal "Charles Xavier", root_tweet["author"]["name"]
    assert_includes root_tweet["author"]["bio"], "Xavier's School for Gifted Youngsters"
    assert_equal 500000, root_tweet["author"]["followers"]
  end

  test "formats thread with numbered positions" do
    conv_id = "conv456"

    tweet1 = ContentSource.create!(
      source_url: "https://x.com/author/status/3001",
      source_type: :tweet,
      title: "Thread tweet 1",
      raw_content: "First in the thread",
      conversation_id: conv_id,
      thread_position: 1,
      published_at: 2.hours.ago,
      metadata: {
        tweet_id: "3001",
        author_username: "author",
        public_metrics: { "like_count" => 100, "retweet_count" => 20 }
      }
    )

    tweet2 = ContentSource.create!(
      source_url: "https://x.com/author/status/3002",
      source_type: :tweet,
      title: "Thread tweet 2",
      raw_content: "Second in the thread",
      conversation_id: conv_id,
      thread_position: 2,
      published_at: 1.hour.ago,
      metadata: { tweet_id: "3002", author_username: "author" }
    )

    bundle = ContentBundle.create!(
      root_content_source: tweet1,
      bundle_type: :thread
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet1, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: tweet2, position: 1, role: :thread_item)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    assert_equal "author", parsed["root_tweets"][0]["username"]
    assert_equal "First in the thread", parsed["root_tweets"][0]["content"]
    assert_equal 1, parsed["thread_items"].length
    assert_equal "Second in the thread", parsed["thread_items"][0]["content"]
  end

  # ─────────────────────────────────────────────────────────
  # RAG discovered section
  # ─────────────────────────────────────────────────────────

  test "format includes rag_discovered tweets" do
    rag_tweet = ContentSource.create!(
      source_url: "https://x.com/someone/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "Discovered tweet about housing policy",
      metadata: {
        tweet_id: SecureRandom.hex(8),
        author_username: "someone",
        public_metrics: { "like_count" => 42 }
      }
    )

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_tweet, position: 1, role: :rag_discovered)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    assert parsed.key?("rag_discovered")
    assert_equal 1, parsed["rag_discovered"].length
    assert_equal "someone", parsed["rag_discovered"][0]["username"]
  end

  test "format delegates rag_discovered articles to PostPromptBuilder" do
    rag_article = ContentSource.create!(
      source_url: "https://example.com/rag-article-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Discovered Article",
      raw_content: "Article discovered via RAG search"
    )

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_article, position: 1, role: :rag_discovered)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    # rag_discovered articles are NOT in formatter output — they're handled
    # by PostPromptBuilder.format_linked_articles_json with budget enforcement
    refute parsed.key?("rag_discovered"),
      "rag_discovered articles should not be in formatter output (PostPromptBuilder handles them)"
    refute_includes output, "Discovered Article"
  end

  test "format omits rag_discovered key when no items" do
    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    refute parsed.key?("rag_discovered")
  end

  test "format handles mixed rag_discovered tweets and articles" do
    rag_tweet = ContentSource.create!(
      source_url: "https://x.com/person/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      raw_content: "A discovered tweet",
      metadata: { tweet_id: SecureRandom.hex(8), author_username: "person" }
    )
    rag_article = ContentSource.create!(
      source_url: "https://example.com/mixed-rag-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Mixed RAG Article",
      raw_content: "Article content"
    )

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_tweet, position: 1, role: :rag_discovered)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_article, position: 2, role: :rag_discovered)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    # Only the tweet should be in rag_discovered — article is delegated to PostPromptBuilder
    assert_equal 1, parsed["rag_discovered"].length
    assert_equal "person", parsed["rag_discovered"][0]["username"]
    refute_includes output, "Mixed RAG Article"
  end

  # ─────────────────────────────────────────────────────────
  # Existing tests
  # ─────────────────────────────────────────────────────────

  test "does not include linked_articles in output" do
    # Linked articles are now handled by PostPromptBuilder with richer metadata
    # (author, publication_type, verbatim tags, etc.) to avoid duplication
    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(8)}",
      source_type: :blog_post,
      title: "Important Article",
      raw_content: "Article content that should not be duplicated."
    )

    bundle = ContentBundle.create!(
      root_content_source: @garry_tweet,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: article, position: 1, role: :linked_article)

    formatter = ContentBundleFormatter.new(bundle)
    output = formatter.format
    parsed = JSON.parse(output)

    # linked_articles should NOT be in the output - PostPromptBuilder handles them
    assert_nil parsed["linked_articles"]
  end

  test "rag_discovered article content not duplicated in prompt" do
    rag_article = ContentSource.create!(
      source_url: "https://example.com/dedup-test-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Big Article",
      raw_content: "UNIQUE_ARTICLE_CONTENT_FOR_DEDUP_TEST " * 100
    )

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_article, position: 1, role: :rag_discovered)

    # Formatter should NOT include the article content
    formatter = ContentBundleFormatter.new(bundle)
    formatter_output = formatter.format
    refute_includes formatter_output, "UNIQUE_ARTICLE_CONTENT_FOR_DEDUP_TEST",
      "rag_discovered article content should not appear in ContentBundleFormatter output"

    # PostPromptBuilder SHOULD include the article content
    builder = PostPromptBuilder.new(bundle)
    builder.instance_variable_set(:@excluded_raw_content_ids, Set.new)
    linked_json = builder.send(:format_linked_articles_json)
    assert_includes linked_json, "UNIQUE_ARTICLE_CONTENT_FOR_DEDUP_TEST",
      "rag_discovered article content should appear in PostPromptBuilder output"
  end

  # ─────────────────────────────────────────────────────────
  # rag_discovered sources: 1 best photo per source, no videos/charts
  # ─────────────────────────────────────────────────────────

  test "all_bundle_images excludes pdf_charts from rag_discovered sources" do
    rag_pdf = ContentSource.create!(
      source_url: "https://example.com/rag-pdf-img-#{SecureRandom.hex(4)}",
      source_type: :pdf_document,
      title: "RAG PDF",
      raw_content: "PDF text",
      generated_summary: "PDF summary"
    )
    ContentMedia.create!(
      content_source: rag_pdf, media_type: :pdf_chart, position: 0,
      original_url: "https://example.com/rag-chart.png", processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: rag_pdf, position: 1, role: :rag_discovered)

    formatter = ContentBundleFormatter.new(bundle)
    images = formatter.all_bundle_images

    rag_media_ids = rag_pdf.content_media.pluck(:id).to_set
    image_ids = images.map(&:id).to_set
    assert_empty rag_media_ids & image_ids, "rag_discovered media should not be in all_bundle_images"
  end

  test "all_bundle_images includes media from root and linked_article sources" do
    root_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet
    )
    root_media = ContentMedia.create!(
      content_source: root_source, media_type: :photo, position: 0,
      original_url: "https://example.com/root-photo.jpg", processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    linked = ContentSource.create!(
      source_url: "https://example.com/linked-#{SecureRandom.hex(4)}",
      source_type: :article,
      title: "Linked Article",
      raw_content: "Content"
    )
    linked_media = ContentMedia.create!(
      content_source: linked, media_type: :photo, position: 0,
      original_url: "https://example.com/linked-photo.jpg", processing_status: :complete,
      source_id: SecureRandom.uuid
    )

    bundle = ContentBundle.create!(root_content_source: root_source, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: root_source, position: 0, role: :root)
    ContentBundleItem.create!(content_bundle: bundle, content_source: linked, position: 1, role: :linked_article)

    formatter = ContentBundleFormatter.new(bundle)
    images = formatter.all_bundle_images
    image_ids = images.map(&:id).to_set

    assert_includes image_ids, root_media.id, "root media should be in all_bundle_images"
    assert_includes image_ids, linked_media.id, "linked_article media should be in all_bundle_images"
  end

  # ─────────────────────────────────────────────────────────
  # Affinity in Tweet JSON
  # ─────────────────────────────────────────────────────────

  test "format_tweet_json includes source_affinity and label" do
    @garry_tweet.update!(affinity_score: 80)

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    tweet_json = formatter.send(:format_tweet_json, @garry_tweet)

    assert_equal @garry_tweet.source_url, tweet_json[:url]
    assert_equal 80, tweet_json[:source_affinity]
    assert_equal "strongly aligned", tweet_json[:source_affinity_label]
  end

  test "format_tweet_json uses inherited affinity when no direct score" do
    org = Organization.create!(name: "Test News Org", gl_affinity_score: -40)
    @garry_tweet.update!(affinity_score: nil, organization: org)

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    tweet_json = formatter.send(:format_tweet_json, @garry_tweet)

    assert_equal(-40, tweet_json[:source_affinity])
    assert_equal "opposed", tweet_json[:source_affinity_label]
  end

  test "format_tweet_json defaults to 0/neutral when no affinity available" do
    @garry_tweet.update!(affinity_score: nil, organization: nil, publication: nil)

    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)

    formatter = ContentBundleFormatter.new(bundle)
    tweet_json = formatter.send(:format_tweet_json, @garry_tweet)

    assert_equal 0, tweet_json[:source_affinity]
    assert_equal "neutral", tweet_json[:source_affinity_label]
  end

  # ─── hero_score sort order ───

  test "all_bundle_media sorts by hero_score descending with AI default" do
    bundle = ContentBundle.create!(root_content_source: @garry_tweet, bundle_type: :single)
    ContentBundleItem.create!(content_bundle: bundle, content_source: @garry_tweet, position: 0, role: :root)

    # Create 3 media with different hero_scores
    high_scored = @garry_tweet.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "hero_score" => 0.9, "width" => 1200, "height" => 800 }
    )
    low_scored = @garry_tweet.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "hero_score" => 0.2, "width" => 800, "height" => 600 }
    )
    # AI-generated media with no hero_score → defaults to 0.5
    ai_source = ContentSource.create!(
      source_type: :ai_generated_image,
      source_url: "ai-image://#{SecureRandom.uuid}"
    )
    bundle.content_bundle_items.create!(
      content_source: ai_source,
      role: :ai_generated_image,
      position: 1
    )
    ai_media = ai_source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      metadata: { "source" => "ai_generated", "width" => 1536, "height" => 1024 }
    )

    formatter = ContentBundleFormatter.new(bundle)
    result = formatter.all_bundle_media

    ids = result.map(&:id)
    high_idx = ids.index(high_scored.id)
    ai_idx = ids.index(ai_media.id)
    low_idx = ids.index(low_scored.id)

    assert high_idx < ai_idx, "high_scored (0.9) should come before AI (0.5 default)"
    assert ai_idx < low_idx, "AI (0.5 default) should come before low_scored (0.2)"
  end
end
