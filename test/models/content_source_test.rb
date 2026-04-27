require "test_helper"

class ContentSourceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @tweet = content_sources(:garry_tweet)
    @article = content_sources(:growsf_article)
    @unscored = content_sources(:unscored_article)
    @news = content_sources(:news_article)
  end

  # Validations
  test "validates source_url presence" do
    source = ContentSource.new(source_type: :blog_post)
    assert_not source.valid?
    assert_includes source.errors[:source_url], "can't be blank"
  end

  test "validates source_url uniqueness" do
    source = ContentSource.new(source_url: @tweet.source_url, source_type: :tweet)
    assert_not source.valid?
    assert_includes source.errors[:source_url], "has already been taken"
  end

  test "validates source_type presence" do
    source = ContentSource.new(source_url: "https://example.com/new")
    assert_not source.valid?
    assert_includes source.errors[:source_type], "can't be blank"
  end

  test "validates affinity_score in range" do
    @tweet.affinity_score = 150
    assert_not @tweet.valid?

    @tweet.affinity_score = -150
    assert_not @tweet.valid?

    @tweet.affinity_score = 50
    assert @tweet.valid?
  end

  test "allows nil affinity_score" do
    @unscored.affinity_score = nil
    assert @unscored.valid?
  end

  # Enums
  test "source_type enum includes all types" do
    assert_equal "tweet", ContentSource.source_types[:tweet]
    assert_equal "article", ContentSource.source_types[:article]
    assert_equal "blog_post", ContentSource.source_types[:blog_post]
  end

  test "ARTICLE_TYPES constant includes all article types" do
    assert_includes ContentSource::ARTICLE_TYPES, "article"
    assert_includes ContentSource::ARTICLE_TYPES, "blog_post"
    assert_not_includes ContentSource::ARTICLE_TYPES, "tweet"
  end

  test "article? returns true for article types" do
    article = ContentSource.new(source_type: :article)
    blog_post = ContentSource.new(source_type: :blog_post)
    tweet = ContentSource.new(source_type: :tweet)

    assert article.article?
    assert blog_post.article?
    assert_not tweet.article?
  end

  # Scopes
  test "scored scope returns sources with affinity_score" do
    scored = ContentSource.scored
    assert_includes scored, @tweet
    assert_includes scored, @article
    assert_not_includes scored, @unscored
  end

  test "needs_scoring scope returns sources without affinity_score" do
    needs = ContentSource.needs_scoring
    assert_includes needs, @unscored
    assert_not_includes needs, @tweet
  end

  test "by_affinity scope orders by affinity_score descending" do
    sources = ContentSource.scored.by_affinity
    scores = sources.map(&:affinity_score)
    assert_equal scores, scores.sort.reverse
  end

  # Instance methods
  test "effective_organization returns direct organization" do
    assert_equal organizations(:growsf), @article.effective_organization
  end

  test "effective_organization returns nil when no organization" do
    assert_nil @unscored.effective_organization
  end

  test "inherited_affinity_score returns org score" do
    assert_equal 100, @article.inherited_affinity_score
  end

  test "inherited_affinity_score returns 0 when no organization" do
    assert_equal 0, @unscored.inherited_affinity_score
  end

  test "needs_scoring? returns true when no score" do
    assert @unscored.needs_scoring?
    assert_not @tweet.needs_scoring?
  end

  test "garry_content? returns true for garry tweets" do
    assert @tweet.garry_content?
  end

  test "garry_content? returns false for non-garry content" do
    assert_not @article.garry_content?
    assert_not content_sources(:opposition_tweet).garry_content?
  end

  test "tweet? returns true for tweet source type" do
    assert @tweet.tweet?
    assert_not @article.tweet?
  end

  # Associations
  test "has many tweet_links as linked_content" do
    assert_respond_to @article, :tweet_links
    assert @article.tweet_links.count >= 1
  end

  test "has many linking_tweets through tweet_links" do
    assert_respond_to @article, :linking_tweets
  end

  # URL Canonicalization
  test "canonicalize_url removes trailing slash" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://example.com/article/")
  end

  test "canonicalize_url preserves root path" do
    assert_equal "https://example.com/",
                 ContentSource.canonicalize_url("https://example.com/")
  end

  test "canonicalize_url removes www prefix" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://www.example.com/article")
  end

  test "canonicalize_url normalizes http to https" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("http://example.com/article")
  end

  test "canonicalize_url lowercases host" do
    assert_equal "https://example.com/Article",
                 ContentSource.canonicalize_url("https://EXAMPLE.COM/Article")
  end

  test "canonicalize_url removes tracking params" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://example.com/article?utm_source=twitter&utm_medium=social")
  end

  test "canonicalize_url preserves non-tracking params" do
    assert_equal "https://example.com/article?page=2",
                 ContentSource.canonicalize_url("https://example.com/article?page=2&utm_source=twitter")
  end

  test "canonicalize_url removes fragment" do
    assert_equal "https://example.com/article",
                 ContentSource.canonicalize_url("https://example.com/article#section")
  end

  test "canonicalizes URL on save" do
    source = ContentSource.create!(
      source_url: "https://www.example.com/test-article/",
      source_type: :blog_post,
      raw_content: "Test content"
    )
    assert_equal "https://example.com/test-article", source.source_url
  end

  test "find_by_url canonicalizes before lookup" do
    source = ContentSource.create!(
      source_url: "https://example.com/unique-test",
      source_type: :blog_post,
      raw_content: "Test content"
    )

    # Should find with trailing slash
    found = ContentSource.find_by_url("https://example.com/unique-test/")
    assert_equal source, found

    # Should find with www
    found = ContentSource.find_by_url("https://www.example.com/unique-test")
    assert_equal source, found
  end

  test "url_exists? canonicalizes before checking" do
    ContentSource.create!(
      source_url: "https://example.com/exists-test",
      source_type: :blog_post,
      raw_content: "Test content"
    )

    assert ContentSource.url_exists?("https://example.com/exists-test/")
    assert ContentSource.url_exists?("https://www.example.com/exists-test")
    assert_not ContentSource.url_exists?("https://example.com/other-url")
  end

  test "uniqueness validation considers canonicalized URL" do
    ContentSource.create!(
      source_url: "https://example.com/dup-test",
      source_type: :blog_post,
      raw_content: "Test content"
    )

    # Try to create with trailing slash - should fail as duplicate
    dup = ContentSource.new(
      source_url: "https://example.com/dup-test/",
      source_type: :blog_post,
      raw_content: "Different content"
    )
    assert_not dup.valid?
    assert_includes dup.errors[:source_url], "has already been taken"
  end

  # ─────────────────────────────────────────────────────────
  # Per-newsroom lookup contract (Schema A/C + Code A)
  # ─────────────────────────────────────────────────────────
  test "find_by_url scopes by newsroom" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    ra = Newsroom.find_by!(slug: "root-access")

    gl_source = ContentSource.create!(
      newsroom: gl,
      source_url: "https://example.com/per-newsroom-find",
      source_type: :article,
      raw_content: "GL copy"
    )
    ra_source = ContentSource.create!(
      newsroom: ra,
      source_url: "https://example.com/per-newsroom-find",
      source_type: :article,
      raw_content: "RA copy"
    )
    refute_equal gl_source, ra_source

    assert_equal gl_source, ContentSource.find_by_url("https://example.com/per-newsroom-find", newsroom: gl)
    assert_equal ra_source, ContentSource.find_by_url("https://example.com/per-newsroom-find", newsroom: ra)
  end

  test "find_by_url raises ArgumentError when no newsroom is resolvable" do
    Current.newsroom = nil
    assert_raises(ArgumentError) do
      ContentSource.find_by_url("https://example.com/fallback-find")
    end
  end

  test "find_by_url uses Current.newsroom when no kwarg given" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    ra = Newsroom.find_by!(slug: "root-access")

    ContentSource.create!(
      newsroom: gl,
      source_url: "https://example.com/current-newsroom-find",
      source_type: :article,
      raw_content: "GL copy"
    )
    ra_source = ContentSource.create!(
      newsroom: ra,
      source_url: "https://example.com/current-newsroom-find",
      source_type: :article,
      raw_content: "RA copy"
    )

    Current.newsroom = ra
    assert_equal ra_source, ContentSource.find_by_url("https://example.com/current-newsroom-find")
  end

  test "find_writing_sample_by_url ignores newsroom" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    sample = ContentSource.create!(
      newsroom: gl,
      source_url: "garrylist://writing-sample/test-sample-1",
      source_type: :writing_sample,
      raw_content: "voice training content",
      crawl_status: :crawl_complete
    )

    assert_equal sample, ContentSource.find_writing_sample_by_url(sample.source_url)

    # Even with a different Current.newsroom, the lookup still finds it.
    Current.newsroom = Newsroom.find_by(slug: "root-access")
    assert_equal sample, ContentSource.find_writing_sample_by_url(sample.source_url)
  end

  test "writing_sample uniqueness is enforced globally, not per-newsroom" do
    gl = Newsroom.find_by!(slug: "garrys-list")
    ra = Newsroom.find_by!(slug: "root-access")

    ContentSource.create!(
      newsroom: gl,
      source_url: "garrylist://writing-sample/dup-uniqueness-test",
      source_type: :writing_sample,
      raw_content: "first",
      crawl_status: :crawl_complete
    )

    dup = ContentSource.new(
      newsroom: ra,
      source_url: "garrylist://writing-sample/dup-uniqueness-test",
      source_type: :writing_sample,
      raw_content: "second",
      crawl_status: :crawl_complete
    )
    assert_not dup.valid?, "writing_sample uniqueness should be global, not scoped to newsroom"
  end

  # ─────────────────────────────────────────────────────────
  # Crawl Error Metadata
  # ─────────────────────────────────────────────────────────

  test "mark_crawl_error! stores error message and metadata" do
    source = ContentSource.create!(
      source_url: "https://example.com/error-test-article",
      source_type: :article,
      crawl_status: :crawling
    )

    metadata = {
      http_status: 403,
      error_type: "cloudflare_block",
      request_url: "https://example.com/error-test-article"
    }

    source.mark_crawl_error!("HTTP 403", metadata: metadata)

    assert source.crawl_crawl_error?
    assert_equal "HTTP 403", source.last_error
    assert_equal 403, source.error_metadata["http_status"]
    assert_equal "cloudflare_block", source.error_metadata["error_type"]
    assert_equal 1, source.error_count
    assert_not_nil source.last_attempted_at
  end

  test "mark_crawl_error! increments error_count on each call" do
    source = ContentSource.create!(
      source_url: "https://example.com/retry-test-article",
      source_type: :article,
      crawl_status: :crawling
    )

    source.mark_crawl_error!("First error")
    assert_equal 1, source.error_count

    source.mark_crawl_error!("Second error")
    assert_equal 2, source.error_count

    source.mark_crawl_error!("Third error")
    assert_equal 3, source.error_count
  end

  test "reset_crawl_for_retry! clears error state including metadata" do
    source = ContentSource.create!(
      source_url: "https://example.com/reset-test-article",
      source_type: :article,
      crawl_status: :crawl_error,
      last_error: "Previous error",
      error_metadata: { http_status: 500, error_type: "server_error" },
      error_count: 2
    )

    source.reset_crawl_for_retry!

    assert source.crawl_crawl_pending?
    assert_nil source.last_error
    assert_equal({}, source.error_metadata)
    assert_equal 2, source.error_count  # error_count is NOT reset
  end

  test "crawl_retriable? returns true when error_count below max" do
    source = ContentSource.create!(
      source_url: "https://example.com/retriable-test",
      source_type: :article,
      crawl_status: :crawl_error,
      error_count: 1
    )

    assert source.crawl_retriable?
  end

  test "crawl_retriable? returns false when error_count at max" do
    source = ContentSource.create!(
      source_url: "https://example.com/failed-test",
      source_type: :article,
      crawl_status: :crawl_error,
      error_count: AppConstants.max_retry_count
    )

    assert_not source.crawl_retriable?
    assert source.crawl_failed_permanently?
  end

  test "crawl_retriable scope finds retriable articles" do
    retriable = ContentSource.create!(
      source_url: "https://example.com/scope-retriable",
      source_type: :article,
      crawl_status: :crawl_error,
      error_count: 1
    )

    failed = ContentSource.create!(
      source_url: "https://example.com/scope-failed",
      source_type: :article,
      crawl_status: :crawl_error,
      error_count: AppConstants.max_retry_count
    )

    retriable_sources = ContentSource.crawl_retriable
    assert_includes retriable_sources, retriable
    assert_not_includes retriable_sources, failed
  end

  # ─────────────────────────────────────────────────────────
  # YouTube Sources
  # ─────────────────────────────────────────────────────────

  test "youtube? returns true for youtube_video source type" do
    source = ContentSource.new(
      source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source_type: :youtube_video
    )
    assert source.youtube?
  end

  test "youtube? returns false for non-youtube source types" do
    assert_not @tweet.youtube?
    assert_not @article.youtube?
  end

  test "youtube_video_id returns video_id from metadata" do
    source = ContentSource.new(
      source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source_type: :youtube_video,
      metadata: { "video_id" => "dQw4w9WgXcQ" }
    )
    assert_equal "dQw4w9WgXcQ", source.youtube_video_id
  end

  test "youtube_video_id falls back to extracting from source_url" do
    source = ContentSource.new(
      source_url: "https://www.youtube.com/watch?v=abc12345678",
      source_type: :youtube_video,
      metadata: nil  # No metadata
    )
    assert_equal "abc12345678", source.youtube_video_id
  end

  test "youtube_video_id returns nil for non-youtube sources" do
    assert_nil @tweet.youtube_video_id
    assert_nil @article.youtube_video_id
  end

  # ─────────────────────────────────────────────────────────
  # Chunkable Integration
  # ─────────────────────────────────────────────────────────

  test "chunkable? returns true when worthy with content" do
    source = ContentSource.create!(
      source_url: "https://example.com/chunkable-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Test content for chunking",
      crawl_status: :crawl_complete
    )
    assert source.chunkable?, "Should be chunkable when worthy with content"
  end

  test "chunkable? returns false when not worthy" do
    source = ContentSource.create!(
      source_url: "https://example.com/not-chunkable-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false,
      raw_content: "Test content"
    )
    assert_not source.chunkable?, "Should not be chunkable when not worthy"
  end

  test "chunkable? returns false when no raw_content" do
    source = ContentSource.create!(
      source_url: "https://example.com/no-content-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: nil
    )
    assert_not source.chunkable?, "Should not be chunkable without raw_content"
  end

  test "chunkable? returns false for blog_post type" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/blog-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      garrylist_worthy: true,
      raw_content: "Blog content"
    )
    assert_not source.chunkable?, "Blog posts should not be chunkable (handled by BlogPostRagService)"
  end

  test "queues ChunkContentJob when garrylist_worthy changes to true" do
    source = ContentSource.create!(
      source_url: "https://example.com/worthy-change-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: false,
      raw_content: "Test content"
    )

    assert_enqueued_with(job: ChunkContentJob, args: ["ContentSource", source.id]) do
      source.update!(garrylist_worthy: true)
    end
  end

  test "queues ChunkContentJob when garrylist_worthy changes to false" do
    source = ContentSource.create!(
      source_url: "https://example.com/unworthy-change-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Test content"
    )

    assert_enqueued_with(job: ChunkContentJob, args: ["ContentSource", source.id]) do
      source.update!(garrylist_worthy: false)
    end
  end

  test "does not queue job when garrylist_worthy unchanged" do
    source = ContentSource.create!(
      source_url: "https://example.com/unchanged-#{SecureRandom.hex(4)}",
      source_type: :article,
      garrylist_worthy: true,
      raw_content: "Test content"
    )

    assert_no_enqueued_jobs(only: ChunkContentJob) do
      source.update!(title: "New title")
    end
  end

  test "does not queue job for blog_post when worthiness changes" do
    source = ContentSource.create!(
      source_url: "https://garryslist.org/posts/no-queue-#{SecureRandom.hex(4)}",
      source_type: :blog_post,
      garrylist_worthy: false,
      raw_content: "Blog content"
    )

    assert_no_enqueued_jobs(only: ChunkContentJob) do
      source.update!(garrylist_worthy: true)
    end
  end

  # ─────────────────────────────────────────────────────────
  # summarize_if_needed!
  # ─────────────────────────────────────────────────────────

  test "summarize_if_needed! calls ContentSummarizer when needs_summary? is true" do
    source = ContentSource.create!(
      source_url: "https://example.com/long-article-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000  # Very long content (over threshold)
    )

    # Stub the summarizer to track if it was called (Mocha style)
    mock_summarizer = mock("summarizer")
    mock_summarizer.expects(:summarize!).returns("Summary text").once

    ContentSummarizer.stubs(:new).returns(mock_summarizer)

    source.summarize_if_needed!
  end

  test "summarize_if_needed! does nothing when needs_summary? is false" do
    source = ContentSource.create!(
      source_url: "https://example.com/short-article-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "Short content"  # Under threshold
    )

    # Should not call ContentSummarizer at all (Mocha style)
    ContentSummarizer.expects(:new).never

    source.summarize_if_needed!  # Should not raise
  end

  test "summarize_if_needed! does nothing when summary already exists" do
    source = ContentSource.create!(
      source_url: "https://example.com/already-summarized-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000,
      generated_summary: "A" * 150  # Must be 100+ chars to pass has_valid_summary? check
    )

    # Should not call ContentSummarizer (Mocha style)
    ContentSummarizer.expects(:new).never

    source.summarize_if_needed!  # Should not raise
  end

  # ─────────────────────────────────────────────────────────
  # has_valid_summary? (delegates to ContentSummarizer.valid_summary?)
  # ─────────────────────────────────────────────────────────

  test "has_valid_summary? returns true for valid summary" do
    source = ContentSource.create!(
      source_url: "https://example.com/valid-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000,
      generated_summary: "A" * 150
    )
    assert source.has_valid_summary?
  end

  test "has_valid_summary? returns false for nil summary" do
    source = ContentSource.create!(
      source_url: "https://example.com/nil-summary-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000,
      generated_summary: nil
    )
    assert_not source.has_valid_summary?
  end

  test "has_valid_summary? returns false for garbled summary" do
    source = ContentSource.create!(
      source_url: "https://example.com/garbled-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000,
      generated_summary: "It appears the section summaries were not included in your message"
    )
    assert_not source.has_valid_summary?
  end

  test "has_valid_summary? returns false for error chunk summary" do
    source = ContentSource.create!(
      source_url: "https://example.com/error-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000,
      generated_summary: "[Error summarizing chunk 1: some error message that is long enough to test]"
    )
    assert_not source.has_valid_summary?
  end

  test "has_valid_summary? returns false for short summary" do
    source = ContentSource.create!(
      source_url: "https://example.com/short-#{SecureRandom.hex(4)}",
      source_type: :article,
      raw_content: "word " * 20_000,
      generated_summary: "Too short"
    )
    assert_not source.has_valid_summary?
  end

  # Affinity label class method
  test "affinity_label returns strongly aligned for 75-100" do
    assert_equal "strongly aligned", ContentSource.affinity_label(75)
    assert_equal "strongly aligned", ContentSource.affinity_label(100)
    assert_equal "strongly aligned", ContentSource.affinity_label(85)
  end

  test "affinity_label returns aligned for 25-74" do
    assert_equal "aligned", ContentSource.affinity_label(25)
    assert_equal "aligned", ContentSource.affinity_label(74)
    assert_equal "aligned", ContentSource.affinity_label(50)
  end

  test "affinity_label returns neutral for -24 to 24" do
    assert_equal "neutral", ContentSource.affinity_label(0)
    assert_equal "neutral", ContentSource.affinity_label(24)
    assert_equal "neutral", ContentSource.affinity_label(-24)
  end

  test "affinity_label returns opposed for -74 to -25" do
    assert_equal "opposed", ContentSource.affinity_label(-25)
    assert_equal "opposed", ContentSource.affinity_label(-74)
    assert_equal "opposed", ContentSource.affinity_label(-50)
  end

  test "affinity_label returns strongly opposed for -100 to -75" do
    assert_equal "strongly opposed", ContentSource.affinity_label(-75)
    assert_equal "strongly opposed", ContentSource.affinity_label(-100)
    assert_equal "strongly opposed", ContentSource.affinity_label(-85)
  end

  test "affinity_label boundary values" do
    # Test exact boundaries between ranges
    assert_equal "strongly aligned", ContentSource.affinity_label(75)
    assert_equal "aligned", ContentSource.affinity_label(74)
    assert_equal "aligned", ContentSource.affinity_label(25)
    assert_equal "neutral", ContentSource.affinity_label(24)
    assert_equal "neutral", ContentSource.affinity_label(-24)
    assert_equal "opposed", ContentSource.affinity_label(-25)
    assert_equal "opposed", ContentSource.affinity_label(-74)
    assert_equal "strongly opposed", ContentSource.affinity_label(-75)
  end

  test "affinity_label returns neutral for nil" do
    assert_equal "neutral", ContentSource.affinity_label(nil)
  end

  test "affinity_display formats score with label" do
    assert_equal "Affinity: -10 (neutral)", ContentSource.affinity_display(-10)
    assert_equal "Affinity: 80 (strongly aligned)", ContentSource.affinity_display(80)
    assert_equal "Affinity: -60 (opposed)", ContentSource.affinity_display(-60)
    assert_equal "Affinity: 0 (neutral)", ContentSource.affinity_display(nil)
  end

  # ─────────────────────────────────────────────────────────
  # ai_readable_content
  # ─────────────────────────────────────────────────────────

  # -- Article source type --

  test "ai_readable_content returns clean_content for articles when both present" do
    source = content_sources(:growsf_article)
    source.update_columns(clean_content: "Clean article text", raw_content: "Raw article text")
    assert_equal "Clean article text", source.ai_readable_content
  end

  test "ai_readable_content falls back to raw_content for articles when clean_content is blank" do
    source = content_sources(:growsf_article)
    source.update_columns(clean_content: "", raw_content: "Raw article text")
    assert_equal "Raw article text", source.ai_readable_content
  end

  test "ai_readable_content falls back to raw_content for articles when clean_content is nil" do
    source = content_sources(:growsf_article)
    source.update_columns(clean_content: nil, raw_content: "Raw article text")
    assert_equal "Raw article text", source.ai_readable_content
  end

  # -- Tweet source type --

  test "ai_readable_content returns raw_content for tweets" do
    source = content_sources(:garry_tweet)
    assert_equal source.raw_content, source.ai_readable_content
  end

  test "ai_readable_content returns nil for tweets with nil raw_content" do
    source = content_sources(:garry_tweet)
    source.update_columns(raw_content: nil)
    assert_nil source.ai_readable_content
  end

  # -- PDF source type --

  test "ai_readable_content returns raw_content for pdf_document" do
    source = content_sources(:housing_policy_pdf)
    assert_equal source.raw_content, source.ai_readable_content
  end

  # -- YouTube source type --

  test "ai_readable_content returns raw_content for youtube_video" do
    source = content_sources(:housing_debate_video)
    assert_equal source.raw_content, source.ai_readable_content
  end

  # -- Blog post happy path --

  test "ai_readable_content returns raw_content for blog_post when raw_content is valid" do
    source = content_sources(:garryslist_housing_post)
    long_content = "A" * 250
    source.update_columns(raw_content: long_content)
    assert_equal long_content, source.ai_readable_content
  end

  test "ai_readable_content returns raw_content for blog_post when raw_content is exactly 200 chars" do
    source = content_sources(:garryslist_housing_post)
    boundary_content = "B" * 200
    source.update_columns(raw_content: boundary_content)
    assert_equal boundary_content, source.ai_readable_content
  end

  # -- Blog post fallback to Post.body --

  test "ai_readable_content falls back to Post.body when raw_content is too short" do
    post = Post.create!(
      title: "AI Readable Test Post",
      content: "",
      author: users(:admin_user),
      status: "published",
      visibility: "public",
      structured_content: { "body" => "This is the real body content from structured_content that should be returned by ai_readable_content." }
    )

    source = content_sources(:garryslist_housing_post)
    source.update_columns(
      raw_content: "Just a title",
      metadata: { "post_id" => post.id }
    )
    source.reload

    result = source.ai_readable_content
    assert_includes result, "AI Readable Test Post"
    assert_includes result, "This is the real body content"
  ensure
    post&.destroy
  end

  test "ai_readable_content falls back to Post.body when raw_content is nil" do
    post = Post.create!(
      title: "Nil Raw Content Test",
      content: "",
      author: users(:admin_user),
      status: "published",
      visibility: "public",
      structured_content: { "body" => "Body text from structured_content field." }
    )

    source = content_sources(:garryslist_housing_post)
    source.update_columns(
      raw_content: nil,
      metadata: { "post_id" => post.id }
    )
    source.reload

    result = source.ai_readable_content
    assert_includes result, "Nil Raw Content Test"
    assert_includes result, "Body text from structured_content field"
  ensure
    post&.destroy
  end

  test "ai_readable_content returns raw_content when Post not found (orphaned metadata)" do
    source = content_sources(:garryslist_housing_post)
    source.update_columns(
      raw_content: "Short orphan",
      metadata: { "post_id" => 999999999 }
    )
    source.reload

    assert_equal "Short orphan", source.ai_readable_content
  end

  test "ai_readable_content returns raw_content when metadata has no post_id" do
    source = content_sources(:garryslist_housing_post)
    source.update_columns(
      raw_content: "No post id",
      metadata: {}
    )
    source.reload

    assert_equal "No post id", source.ai_readable_content
  end

  # -- Unknown/other source type --

  test "ai_readable_content returns raw_content for unknown source_type" do
    source = content_sources(:growsf_article)
    # Bypass enum validation to test the else branch
    source.define_singleton_method(:source_type) { "something_new" }
    source.update_columns(raw_content: "Unknown type content")
    assert_equal "Unknown type content", source.ai_readable_content
  end

  # ─────────────────────────────────────────────────────────
  # sanitize_metadata
  # ─────────────────────────────────────────────────────────

  test "sanitize_metadata returns empty hash for nil" do
    assert_equal({}, ContentSource.sanitize_metadata(nil))
  end

  test "sanitize_metadata returns empty hash for blank string" do
    assert_equal({}, ContentSource.sanitize_metadata(""))
  end

  test "sanitize_metadata passes through flat string/numeric/boolean values" do
    input = { "title" => "Hello", "count" => 42, "active" => true, "ratio" => 3.14, "empty" => nil }
    result = ContentSource.sanitize_metadata(input)
    assert_equal "Hello", result["title"]
    assert_equal 42, result["count"]
    assert_equal true, result["active"]
    assert_in_delta 3.14, result["ratio"]
    assert_nil result["empty"]
    assert_equal 5, result.size
  end

  test "sanitize_metadata strips nested objects and arrays" do
    input = {
      "good" => "kept",
      "nested_hash" => { "evil" => "dropped" },
      "nested_array" => [1, 2, 3],
      "also_good" => 99
    }
    result = ContentSource.sanitize_metadata(input)
    assert_equal({ "good" => "kept", "also_good" => 99 }, result)
  end

  test "sanitize_metadata strips non-string keys" do
    input = { "valid_key" => "yes", 123 => "no" }
    result = ContentSource.sanitize_metadata(input)
    assert_equal({ "valid_key" => "yes" }, result)
  end

  test "sanitize_metadata caps at 50 keys" do
    input = (1..60).each_with_object({}) { |i, h| h["key_#{i}"] = "val_#{i}" }
    result = ContentSource.sanitize_metadata(input)
    assert_equal 50, result.size
  end

  test "sanitize_metadata handles ActionController::Parameters" do
    params = ActionController::Parameters.new("source" => "openclaw", "version" => 2)
    result = ContentSource.sanitize_metadata(params)
    assert_equal "openclaw", result["source"]
    assert_equal 2, result["version"]
  end

  # ─────────────────────────────────────────────────────────
  # Transcript sentence boundaries
  # ─────────────────────────────────────────────────────────

  test "clean_transcript adds sentence boundaries to unpunctuated text" do
    source = ContentSource.new(source_url: "https://example.com/test", source_type: :youtube_video)
    text = "so we went down there and we talked to the mayor Then we decided to go home After that nothing happened"
    result = source.send(:clean_transcript, text)

    assert_includes result, "mayor.", "Should insert period before uppercase transition"
    assert_includes result, "home.", "Should insert period before uppercase transition"
  end

  test "clean_transcript preserves already-punctuated text" do
    source = ContentSource.new(source_url: "https://example.com/test", source_type: :youtube_video)
    text = "This is a sentence. Here is another one. And a third sentence. More text follows. Final sentence here."
    result = source.send(:clean_transcript, text)

    assert_equal text, result, "Should not modify already-punctuated text"
  end

  test "add_sentence_boundaries only fires on low punctuation ratio" do
    source = ContentSource.new(source_url: "https://example.com/test", source_type: :youtube_video)
    # 5 periods in 20 words = 0.25 ratio, well above 0.02 threshold
    text = "First. Second. Third. Fourth. Fifth. The End"
    result = source.send(:add_sentence_boundaries, text)

    assert_equal text, result, "Should skip text with reasonable punctuation"
  end

  # ─── propagate_worthiness_to_bundle_items ────────────────────

  test "propagate_worthiness updates bundle items and enqueues chunk jobs" do
    root = ContentSource.create!(
      source_url: "https://example.com/root-worthy",
      source_type: :tweet,
      raw_content: "Root tweet",
      garrylist_worthy: false
    )
    child = ContentSource.create!(
      source_url: "https://example.com/child-unworthy",
      source_type: :tweet,
      raw_content: "Child tweet",
      garrylist_worthy: false
    )
    bundle = ContentBundle.create!(root_content_source: root, bundle_type: :thread)
    bundle.content_bundle_items.create!(content_source: root, role: :root, position: 0)
    bundle.content_bundle_items.create!(content_source: child, role: :thread_item, position: 1)

    # Trigger worthiness propagation by marking root as worthy
    root.update!(garrylist_worthy: true)

    assert child.reload.garrylist_worthy?, "Child source should be marked worthy"
    assert_enqueued_with(job: ChunkContentJob, args: ["ContentSource", child.id])
  end
end
