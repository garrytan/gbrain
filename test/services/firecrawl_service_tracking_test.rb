require "test_helper"

class FirecrawlServiceTrackingTest < ActiveSupport::TestCase
  setup do
    # Remove global stub so real scrape method runs
    FirecrawlService.unstub(:scrape)
  end

  test "scrape passes correlation_id and caller_class on success" do
    Thread.current[:active_job_id] = "job-fc-123"

    mock_metadata = { "title" => "Test", "source_url" => "https://example.com" }
    mock_result = stub(success?: true, markdown: "# Test", metadata: mock_metadata)
    mock_response = stub(success?: true, result: mock_result)
    Firecrawl::ScrapeRequest.any_instance.stubs(:submit).returns(mock_response)

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    FirecrawlService.scrape("https://example.com")

    assert_equal "job-fc-123", tracked[:correlation_id]
    assert_equal "FirecrawlService", tracked[:caller_class]
    assert_equal "success", tracked[:status]
  ensure
    Thread.current[:active_job_id] = nil
  end

  test "scrape passes correlation_id and caller_class on error" do
    Thread.current[:active_job_id] = "job-fc-456"

    Firecrawl::ScrapeRequest.any_instance.stubs(:submit).raises(Errno::ECONNREFUSED)
    FirecrawlService.stubs(:sleep) # skip retry delays

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    assert_raises(FirecrawlService::ServerError) { FirecrawlService.scrape("https://example.com/missing") }

    assert_equal "job-fc-456", tracked[:correlation_id]
    assert_equal "FirecrawlService", tracked[:caller_class]
    assert_equal "error", tracked[:status]
  ensure
    Thread.current[:active_job_id] = nil
  end
end
