require "test_helper"

class MediaIngestServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "ingest_from_url creates content source and media for YouTube URL" do
    url = "https://www.youtube.com/watch?v=test_ingest_yt"

    result = MediaIngestService.ingest_from_url(url)

    assert result[:success]
    assert result[:content_media].persisted?
    assert result[:content_source].persisted?
    assert_equal "youtube", result[:content_media].media_type
    assert_equal "pending", result[:content_media].processing_status
    assert_equal "youtube_video", result[:content_source].source_type
    # ContentSource canonicalizes URLs (strips www., etc.)
    assert_equal ContentSource.canonicalize_url(url), result[:content_source].source_url
  end

  test "ingest_from_url creates content source and media for article URL" do
    url = "https://sfchronicle.com/politics/article/city-council-meeting"

    result = MediaIngestService.ingest_from_url(url)

    assert result[:success]
    assert_equal "photo", result[:content_media].media_type
    assert_equal "article", result[:content_source].source_type
  end

  test "ingest_from_url creates content source and media for PDF URL" do
    url = "https://sfgov.org/budget/2024-report.pdf"

    result = MediaIngestService.ingest_from_url(url)

    assert result[:success]
    assert_equal "pdf_page", result[:content_media].media_type
    assert_equal "pdf_document", result[:content_source].source_type
  end

  test "ingest_from_url saves research_instructions on content media" do
    url = "https://www.youtube.com/watch?v=test_research"

    result = MediaIngestService.ingest_from_url(url,
      research_instructions: "Look for campaign finance connections")

    assert result[:success]
    assert_equal "Look for campaign finance connections", result[:content_media].research_instructions
  end

  test "ingest_from_url returns existing media on duplicate URL" do
    url = "https://sfchronicle.com/politics/article/dedup-test"

    result1 = MediaIngestService.ingest_from_url(url)
    result2 = MediaIngestService.ingest_from_url(url)

    assert result1[:success]
    assert result2[:success]
    assert_equal result1[:content_media].id, result2[:content_media].id
    assert_equal result1[:content_source].id, result2[:content_source].id
  end

  test "ingest_from_url rejects invalid URLs" do
    result = MediaIngestService.ingest_from_url("not-a-url")

    assert_not result[:success]
    assert_match(/Invalid URL/, result[:error])
  end

  test "ingest_from_url rejects blank URLs" do
    result = MediaIngestService.ingest_from_url("   ")

    assert_not result[:success]
    assert_match(/Invalid URL/, result[:error])
  end

  test "ingest_from_url enqueues MediaIngestJob" do
    url = "https://www.youtube.com/watch?v=test_job_queue"

    assert_enqueued_with(job: MediaIngestJob) do
      MediaIngestService.ingest_from_url(url)
    end
  end
end
