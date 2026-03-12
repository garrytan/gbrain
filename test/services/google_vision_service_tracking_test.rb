require "test_helper"

class GoogleVisionServiceTrackingTest < ActiveSupport::TestCase
  setup do
    @service = GoogleVisionService.new
    # Remove global stub so real detect_text method runs
    GoogleVisionService.any_instance.unstub(:detect_text)
    @service.stubs(:api_key).returns("test-key")
  end

  test "detect_text passes correlation_id and caller_class on success" do
    Thread.current[:active_job_id] = "job-gv-123"

    # Stub at HTTP layer
    @service.stubs(:call_api_with_retry).returns(
      { "responses" => [{ "fullTextAnnotation" => { "text" => "Hello", "pages" => [] } }] }
    )

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    @service.detect_text(image_data: "base64data", image_width: 100, image_height: 100)

    assert_equal "job-gv-123", tracked[:correlation_id]
    assert_equal "GoogleVisionService", tracked[:caller_class]
    assert_equal "success", tracked[:status]
  ensure
    Thread.current[:active_job_id] = nil
  end

  test "detect_text passes correlation_id and caller_class on error" do
    Thread.current[:active_job_id] = "job-gv-456"

    @service.stubs(:call_api_with_retry).raises(GoogleVisionService::VisionError, "API error: 500")

    tracked = nil
    ApiUsageLog.stubs(:track!).with { |**attrs| tracked = attrs; true }

    assert_raises(GoogleVisionService::VisionError) do
      @service.detect_text(image_data: "base64data", image_width: 100, image_height: 100)
    end

    assert_equal "job-gv-456", tracked[:correlation_id]
    assert_equal "GoogleVisionService", tracked[:caller_class]
    assert_equal "error", tracked[:status]
  ensure
    Thread.current[:active_job_id] = nil
  end
end
