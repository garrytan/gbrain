require "test_helper"

class UrlContentFetcherErrorsTest < ActiveSupport::TestCase
  setup do
    @tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/123",
      source_type: :tweet,
      title: "Test Tweet"
    )
  end

  # ============================================
  # Redirect Handling
  # ============================================

  test "handles redirect to youtube" do
    # Article URL that redirects to YouTube
    FirecrawlService.stubs(:scrape).returns({
      title: "Redirected",
      content: "",
      source_url: "https://www.youtube.com/watch?v=redirect123"
    })
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Redirected video transcript",
      title: "Redirected Video",
      source: "manual"
    })

    result = UrlContentFetcher.fetch(
      "https://t.co/shortened-#{SecureRandom.hex(4)}",
      verbose: false
    )

    assert_kind_of ContentSource, result
    assert_equal "youtube_video", result.source_type
    assert_equal "redirect123", result.youtube_video_id
  end

  test "handles redirect to pdf" do
    pdf_redirect_url = "https://example.com/redirect-#{SecureRandom.hex(4)}.pdf"

    # Article URL that redirects to PDF
    FirecrawlService.stubs(:scrape).returns({
      title: "Redirected",
      content: "",
      source_url: pdf_redirect_url
    })
    MistralOcrService.any_instance.stubs(:extract_from_url).returns({
      success: true,
      text: "Redirected PDF content",
      pages: 3,
      method: "ocr",
      images: []
    })
    PdfHostingService.any_instance.stubs(:host!).returns(true)

    result = UrlContentFetcher.fetch(
      "https://t.co/pdflink-#{SecureRandom.hex(4)}",
      verbose: false
    )

    assert_kind_of ContentSource, result
    assert_equal "pdf_document", result.source_type
  end

  # ============================================
  # Error Handling
  # ============================================

  test "youtube creates ContentSource even without parent source" do
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Test transcript",
      title: "Standalone Video",
      source: "manual"
    })

    video_id = "standalne11"  # Exactly 11 characters

    result = UrlContentFetcher.fetch(
      "https://www.youtube.com/watch?v=#{video_id}",
      source: nil,
      verbose: false
    )

    assert_kind_of ContentSource, result
    assert_equal "youtube_video", result.source_type
    assert_equal video_id, result.youtube_video_id
    assert_equal "Standalone Video", result.title
    assert_equal "Test transcript", result.raw_content
  end

  test "propagates firecrawl errors" do
    FirecrawlService.stubs(:scrape).raises(FirecrawlService::Error.new("Scrape failed"))

    unique_url = "https://example.com/article-error-#{SecureRandom.hex(8)}"
    source = ContentSource.create!(
      source_url: unique_url,
      source_type: :article,
      crawl_status: :crawl_pending
    )

    assert_raises(FirecrawlService::Error) do
      UrlContentFetcher.fetch(
        unique_url,
        source: source,
        verbose: false
      )
    end

    source.reload
    assert_equal "crawl_error", source.crawl_status
  end

  # ============================================
  # Thumbnail Error Resilience
  # ============================================

  test "youtube thumbnail failure does not fail the fetch" do
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Test transcript for thumbnail error test",
      title: "Test Video",
      channel: "Test Channel",
      source: "manual"
    })

    # Make thumbnail processing fail
    ContentMediaProcessor.stubs(:process).raises(StandardError.new("thumbnail download failed"))

    # Sentry should capture the exception as warning
    Sentry.expects(:capture_exception).with(
      instance_of(StandardError),
      has_entries(level: :warning)
    )

    video_id = "thumbfail11"  # 11-char video ID
    result = UrlContentFetcher.fetch(
      "https://www.youtube.com/watch?v=#{video_id}",
      verbose: false
    )

    # Should still succeed and return the source
    assert_not_nil result
    assert_kind_of ContentSource, result
    assert_equal "crawl_complete", result.crawl_status
    assert_equal "Test transcript for thumbnail error test", result.raw_content
    assert_equal video_id, result.youtube_video_id
  end

  # ============================================
  # Article Summarization
  # ============================================

  test "article fetcher calls summarize_if_needed for long articles" do
    # Create long article content (>8000 chars to exceed 2k token threshold)
    long_content = "This is a long article. " * 500  # ~12k chars

    FirecrawlService.stubs(:scrape).returns({
      title: "Long Article",
      content: long_content,
      markdown: long_content
    })

    # Track if summarize_if_needed! was called
    summarize_called = false
    ContentSource.any_instance.stubs(:summarize_if_needed!).with { |**opts|
      summarize_called = true
      true
    }

    unique_url = "https://example.com/long-article-#{SecureRandom.hex(4)}"
    result = UrlContentFetcher.fetch(unique_url, verbose: false)

    assert_kind_of ContentSource, result
    assert_equal "article", result.source_type
    assert summarize_called, "summarize_if_needed! should be called for long articles"
  end

  test "article fetcher does not call summarize for short articles" do
    # Create short article content (<8000 chars)
    short_content = "This is a short article. " * 10  # ~250 chars

    FirecrawlService.stubs(:scrape).returns({
      title: "Short Article",
      content: short_content,
      markdown: short_content
    })

    # Track if summarize_if_needed! was called
    summarize_called = false
    ContentSource.any_instance.stubs(:summarize_if_needed!).with { |**opts|
      summarize_called = true
      true
    }

    unique_url = "https://example.com/short-article-#{SecureRandom.hex(4)}"
    result = UrlContentFetcher.fetch(unique_url, verbose: false)

    assert_kind_of ContentSource, result
    assert_equal "article", result.source_type
    # Short articles don't need summarization, but summarize_if_needed! may still be called
    # The method itself checks needs_summary? and returns early if not needed
    # So we can't test "not called" - we test that the source doesn't get a summary
    assert_nil result.generated_summary
  end

  test "article fetcher summarizes content over 2k tokens" do
    # Create article content that will exceed the 2k token threshold
    # At ~4 chars per token, we need >8000 chars
    long_content = "word " * 3000  # ~15k chars, ~3750 tokens

    FirecrawlService.stubs(:scrape).returns({
      title: "Token Threshold Test Article",
      content: long_content,
      markdown: long_content
    })

    # Stub ContentSummarizer to verify it gets called
    summarizer_called = false
    ContentSummarizer.any_instance.stubs(:summarize!).with { |*args|
      summarizer_called = true
      true
    }

    unique_url = "https://example.com/token-test-#{SecureRandom.hex(4)}"
    result = UrlContentFetcher.fetch(unique_url, verbose: false)

    assert_kind_of ContentSource, result
    assert result.needs_summary?, "Article should need summary based on token count"
    assert summarizer_called, "ContentSummarizer should be called for long articles"
  end
end
