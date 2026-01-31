require "test_helper"

class UrlContentFetcherTest < ActiveSupport::TestCase
  setup do
    @tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/123",
      source_type: :tweet,
      title: "Test Tweet"
    )
  end

  # ============================================
  # URL Type Detection & Routing
  # ============================================

  test "routes youtube.com/watch URLs to youtube fetcher" do
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Test transcript",
      source: "manual"
    })

    result = UrlContentFetcher.fetch(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source: @tweet_source,
      verbose: false
    )

    assert_kind_of ContentMedia, result
    assert_equal "youtube", result.media_type
    assert_equal "dQw4w9WgXcQ", result.source_id
  end

  test "routes youtu.be URLs to youtube fetcher" do
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Test transcript",
      source: "manual"
    })

    result = UrlContentFetcher.fetch(
      "https://youtu.be/dQw4w9WgXcQ",
      source: @tweet_source,
      verbose: false
    )

    assert_kind_of ContentMedia, result
    assert_equal "youtube", result.media_type
  end

  test "routes .pdf URLs to pdf fetcher" do
    MistralOcrService.any_instance.stubs(:extract_from_url).returns({
      success: true,
      text: "PDF content here",
      pages: 5,
      method: "ocr",
      images: []
    })
    PdfHostingService.any_instance.stubs(:host!).returns(true)

    result = UrlContentFetcher.fetch(
      "https://example.com/document.pdf",
      verbose: false
    )

    assert_kind_of ContentSource, result
    assert_equal "pdf_document", result.source_type
    assert_equal "PDF content here", result.raw_content
  end

  test "routes arxiv PDF URLs to pdf fetcher" do
    MistralOcrService.any_instance.stubs(:extract_from_url).returns({
      success: true,
      text: "Research paper content",
      pages: 12,
      method: "text",
      images: []
    })
    PdfHostingService.any_instance.stubs(:host!).returns(true)

    result = UrlContentFetcher.fetch(
      "https://arxiv.org/pdf/2301.00001.pdf",
      verbose: false
    )

    assert_kind_of ContentSource, result
    assert_equal "pdf_document", result.source_type
  end

  test "routes regular URLs to article fetcher" do
    FirecrawlService.stubs(:scrape).returns({
      title: "Test Article",
      content: "Article content here",
      markdown: "# Test Article\n\nArticle content here"
    })

    result = UrlContentFetcher.fetch(
      "https://example.com/article-#{SecureRandom.hex(4)}",
      verbose: false
    )

    assert_kind_of ContentSource, result
    # UrlContentFetcher creates with :article type
    assert_equal "article", result.source_type
  end

  # ============================================
  # YouTube Deduplication
  # ============================================

  test "deduplicates youtube videos by video_id" do
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Test transcript",
      source: "manual"
    })

    # First fetch creates media
    result1 = UrlContentFetcher.fetch(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source: @tweet_source,
      verbose: false
    )

    # Second fetch with different URL format returns same media
    result2 = UrlContentFetcher.fetch(
      "https://youtu.be/dQw4w9WgXcQ",
      source: @tweet_source,
      verbose: false
    )

    assert_equal result1.id, result2.id
    assert_equal 1, ContentMedia.where(source_id: "dQw4w9WgXcQ").count
  end

  # ============================================
  # Redirect Handling
  # ============================================

  test "handles redirect to youtube" do
    # Need a fresh source to attach YouTube media to
    redirect_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Test Tweet for Redirect"
    )

    # Article URL that redirects to YouTube
    FirecrawlService.stubs(:scrape).returns({
      title: "Redirected",
      content: "",
      source_url: "https://www.youtube.com/watch?v=redirect123"
    })
    YoutubeTranscriptService.any_instance.stubs(:fetch_transcript).returns({
      success: true,
      transcript: "Redirected video transcript",
      source: "manual"
    })

    result = UrlContentFetcher.fetch(
      "https://t.co/shortened-#{SecureRandom.hex(4)}",
      source: redirect_source,
      verbose: false
    )

    assert_kind_of ContentMedia, result
    assert_equal "youtube", result.media_type
    assert_equal "redirect123", result.source_id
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

  test "returns nil for youtube without source" do
    result = UrlContentFetcher.fetch(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      source: nil,
      verbose: false
    )

    assert_nil result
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
end
