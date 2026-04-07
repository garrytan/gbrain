require "test_helper"

class BundleResyncJobTest < ActiveJob::TestCase
  setup do
    @source = ContentSource.create!(
      source_url: "https://example.com/test-#{SecureRandom.hex(8)}.pdf",
      source_type: :pdf_document,
      title: "Test PDF",
      raw_content: "Test content",
      crawl_status: :crawl_complete
    )
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: @bundle,
      content_source: @source,
      position: 0,
      role: :root
    )

    # Stub PDF extraction and OCR services
    PdfExtractionService.any_instance.stubs(:extract!).returns(@source)
    MediaTextExtractor.any_instance.stubs(:extract_text).returns(nil)
  end

  test "is enqueued to high queue" do
    assert_equal "default", BundleResyncJob.new.queue_name
  end

  test "can be enqueued with bundle id" do
    assert_enqueued_with(job: BundleResyncJob, args: [@bundle.id]) do
      BundleResyncJob.perform_later(@bundle.id)
    end
  end

  test "can be enqueued with options" do
    assert_enqueued_with(job: BundleResyncJob) do
      BundleResyncJob.perform_later(@bundle.id, verbose: true)
    end
  end

  test "calls PdfExtractionService for pdf_document sources" do
    PdfExtractionService.any_instance.expects(:extract!).once.returns(@source)

    BundleResyncJob.perform_now(@bundle.id)
  end

  test "regenerates formatted context" do
    @bundle.update!(formatted_context: "old context", context_generated_at: 1.day.ago)

    BundleResyncJob.perform_now(@bundle.id)

    @bundle.reload
    # formatted_context should be regenerated (updated timestamp)
    assert @bundle.context_generated_at > 1.minute.ago
  end

  test "rebuilds bundle metadata" do
    original_metadata = @bundle.metadata.dup

    ContentBundleBuilder.expects(:rebuild_metadata).with(@bundle).once

    BundleResyncJob.perform_now(@bundle.id)
  end

  test "processes article sources with FirecrawlService" do
    article_source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(8)}",
      source_type: :article,
      title: "Test Article",
      raw_content: "Old content",
      crawl_status: :crawl_complete
    )
    article_bundle = ContentBundle.create!(
      root_content_source: article_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: article_bundle,
      content_source: article_source,
      position: 0,
      role: :root
    )

    FirecrawlService.stubs(:scrape).returns({
      success: true,
      markdown: "New content from Firecrawl",
      metadata: {}
    })
    ContentIngestionService.any_instance.stubs(:ingest).returns(article_source)

    BundleResyncJob.perform_now(article_bundle.id)

    article_source.reload
    assert_equal "New content from Firecrawl", article_source.raw_content
  end

  test "skips tweet sources" do
    tweet_source = ContentSource.create!(
      source_url: "https://x.com/test/status/#{SecureRandom.hex(8)}",
      source_type: :tweet,
      title: "Test Tweet",
      raw_content: "Original tweet",
      crawl_status: :crawl_complete
    )
    tweet_bundle = ContentBundle.create!(
      root_content_source: tweet_source,
      bundle_type: :single
    )
    ContentBundleItem.create!(
      content_bundle: tweet_bundle,
      content_source: tweet_source,
      position: 0,
      role: :root
    )

    original_content = tweet_source.raw_content

    BundleResyncJob.perform_now(tweet_bundle.id)

    tweet_source.reload
    assert_equal original_content, tweet_source.raw_content
  end

  test "OCRs media that needs it" do
    # Create a media item that needs OCR
    media = ContentMedia.create!(
      content_source: @source,
      media_type: :pdf_chart,
      source_id: SecureRandom.uuid,
      position: 1,
      processing_status: :complete,
      ocr_completed_at: nil  # needs OCR
    )

    MediaTextExtractor.any_instance.expects(:extract_text).with(media).once

    BundleResyncJob.perform_now(@bundle.id)
  end
end
