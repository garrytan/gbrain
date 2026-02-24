require "test_helper"

class PosthogVisitorCountServiceTest < ActiveSupport::TestCase
  setup do
    @service = PosthogVisitorCountService.new
  end

  test "returns nil when no API key configured" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns(nil)
    service = PosthogVisitorCountService.new

    # posthog_request will fail with nil auth — rescue returns nil
    Net::HTTP.any_instance.stubs(:request).raises(RuntimeError, "no key")

    assert_nil service.unique_visitors(days: 30)
  end

  test "returns integer count on successful response" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_key")

    mock_response = stub(
      is_a?: true,
      body: { results: [[4567]] }.to_json
    )
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = PosthogVisitorCountService.new
    assert_equal 4567, service.unique_visitors(days: 30)
  end

  test "returns nil on API error" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_key")

    mock_response = stub(
      is_a?: false,
      code: "500",
      body: "Internal Server Error"
    )
    Net::HTTP.any_instance.stubs(:request).returns(mock_response)

    service = PosthogVisitorCountService.new
    assert_nil service.unique_visitors(days: 7)
  end

  test "returns nil on timeout" do
    Rails.application.credentials.stubs(:dig).with(:posthog, :api_key).returns("test_key")

    Net::HTTP.any_instance.stubs(:request).raises(Net::ReadTimeout)

    service = PosthogVisitorCountService.new
    assert_nil service.unique_visitors(days: 1)
  end

  test "has 5 second timeout" do
    assert_equal 5, PosthogVisitorCountService.posthog_timeout
  end
end
