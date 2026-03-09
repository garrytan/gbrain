# frozen_string_literal: true

require "test_helper"

class AnalyzeWritingSampleJobTest < ActiveSupport::TestCase
  test "calls WritingSampleAnalyzerService" do
    source = content_sources(:writing_sample_text)
    source.update!(metadata: {}) # Clear existing analysis

    service = mock
    service.expects(:analyze!)
    WritingSampleAnalyzerService.stubs(:new).returns(service)

    AnalyzeWritingSampleJob.perform_now(source.id)
  end

  test "marks source error on AnalysisError" do
    source = content_sources(:writing_sample_text)
    source.update!(metadata: {})

    service = mock
    service.expects(:analyze!).raises(WritingSampleAnalyzerService::AnalysisError, "bad content")
    WritingSampleAnalyzerService.stubs(:new).returns(service)

    AnalyzeWritingSampleJob.perform_now(source.id)
    source.reload

    assert_equal "crawl_error", source.crawl_status
  end

  test "fetches URL content before analyzing for URL sources" do
    source = content_sources(:writing_sample_pending)
    # Source has no raw_content and an HTTP URL, so job should fetch first

    UrlContentFetcher.expects(:fetch).with(source.source_url, source: anything)

    service = mock
    service.expects(:analyze!)
    WritingSampleAnalyzerService.stubs(:new).returns(service)

    AnalyzeWritingSampleJob.perform_now(source.id)
  end

  test "marks source error on FirecrawlService::Error" do
    source = content_sources(:writing_sample_pending)

    UrlContentFetcher.expects(:fetch).raises(FirecrawlService::Error, "403 Forbidden")

    AnalyzeWritingSampleJob.perform_now(source.id)
    source.reload

    assert_equal "crawl_error", source.crawl_status
  end
end
