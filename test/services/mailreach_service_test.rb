require "test_helper"

class MailreachServiceTest < ActiveSupport::TestCase
  setup do
    @service = MailreachService.new(api_key: "test_key")
  end

  test "raises if no API key" do
    Rails.application.credentials.stubs(:dig).with(:mailreach, :api_key).returns(nil)
    assert_raises(RuntimeError, "MailReach API key not configured") do
      MailreachService.new
    end
  end

  test "create_spam_test returns parsed response" do
    response_body = {
      "public_id" => "abc123",
      "completed" => false,
      "results" => [
        { "email" => "seed1@test.com", "provider" => "gmail", "received_in" => nil },
        { "email" => "seed2@test.com", "provider" => "outlook", "received_in" => nil }
      ]
    }

    @service.stubs(:post).returns(response_body)

    result = @service.create_spam_test
    assert_equal "abc123", result["public_id"]
    assert_equal 2, result["results"].size
    assert_nil result["results"][0]["received_in"]
  end

  test "get_spam_test returns parsed response" do
    response_body = {
      "public_id" => "abc123",
      "completed" => true,
      "results" => [
        { "email" => "seed1@test.com", "provider" => "gmail", "received_in" => "inbox" },
        { "email" => "seed2@test.com", "provider" => "outlook", "received_in" => "spam" }
      ]
    }

    @service.stubs(:get).returns(response_body)

    result = @service.get_spam_test("abc123")
    assert result["completed"]
    assert_equal "inbox", result["results"][0]["received_in"]
    assert_equal "spam", result["results"][1]["received_in"]
  end

  test "raises RateLimitError on 429" do
    @service.stubs(:post).raises(MailreachService::RateLimitError.new("rate limited"))

    assert_raises(MailreachService::RateLimitError) do
      @service.create_spam_test
    end
  end

  test "raises ApiError on non-success response" do
    @service.stubs(:post).raises(MailreachService::ApiError.new("server error"))

    assert_raises(MailreachService::ApiError) do
      @service.create_spam_test
    end
  end

  test "list_spam_tests returns parsed response" do
    response_body = [
      { "public_id" => "test1", "completed" => true, "results" => [] },
      { "public_id" => "test2", "completed" => false, "results" => [] }
    ]

    @service.stubs(:get).returns(response_body)

    result = @service.list_spam_tests
    assert_equal 2, result.size
    assert_equal "test1", result[0]["public_id"]
  end

  test "RateLimitError is a subclass of ApiError" do
    assert MailreachService::RateLimitError < MailreachService::ApiError
  end

  test "ApiError stores response code and body" do
    error = MailreachService::ApiError.new("test", code: "500", body: '{"error":"oops"}')
    assert_equal "500", error.response_code
    assert_equal '{"error":"oops"}', error.response_body
  end
end
