require "test_helper"

class ExaServiceTrackingTest < ActiveSupport::TestCase
  setup do
    @service = ExaService.new
    # Remove global stub so real search method runs (hitting our HTTP stubs)
    ExaService.any_instance.unstub(:search)
    @service.stubs(:api_key).returns("test-key")
  end

  test "search passes correlation_id and caller_class on success" do
    Thread.current[:active_job_id] = "job-exa-123"

    # Stub at HTTP layer — call_api_with_retry returns raw result array
    @service.stubs(:call_api_with_retry).returns([{ "title" => "Test", "url" => "https://example.com" }])

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    @service.search(query: "test query", num_results: 1)

    assert_equal "job-exa-123", tracked[:correlation_id]
    assert_equal "ExaService", tracked[:caller_class]
    assert_equal "success", tracked[:status]
  ensure
    Thread.current[:active_job_id] = nil
  end

  test "search passes correlation_id and caller_class on error" do
    Thread.current[:active_job_id] = "job-exa-456"

    @service.stubs(:call_api_with_retry).raises(ExaService::Error, "API failure")

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    assert_raises(ExaService::Error) { @service.search(query: "test", num_results: 1) }

    assert_equal "job-exa-456", tracked[:correlation_id]
    assert_equal "ExaService", tracked[:caller_class]
    assert_equal "error", tracked[:status]
  ensure
    Thread.current[:active_job_id] = nil
  end

  test "search passes nil correlation_id when not in a job" do
    Thread.current[:active_job_id] = nil

    @service.stubs(:call_api_with_retry).returns([])

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    @service.search(query: "test", num_results: 1)

    assert_nil tracked[:correlation_id]
    assert_equal "ExaService", tracked[:caller_class]
  end
end
