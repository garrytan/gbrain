require "test_helper"

class RetryWithBackoffTest < ActiveSupport::TestCase
  class TestService
    include RetryWithBackoff
  end

  class TestError < StandardError; end
  class RateLimitError < StandardError; end

  setup do
    @service = TestService.new
  end

  # with_retry tests
  test "with_retry returns block result on success" do
    result = @service.with_retry { "success" }
    assert_equal "success", result
  end

  test "with_retry retries on error" do
    attempts = 0
    result = @service.with_retry(max_attempts: 3, base_delay: 0.01) do
      attempts += 1
      raise TestError, "fail" if attempts < 2
      "success after retry"
    end

    assert_equal 2, attempts
    assert_equal "success after retry", result
  end

  test "with_retry raises after max attempts" do
    attempts = 0
    assert_raises(TestError) do
      @service.with_retry(max_attempts: 2, base_delay: 0.01) do
        attempts += 1
        raise TestError, "always fails"
      end
    end

    assert_equal 2, attempts
  end

  test "with_retry only retries specified error classes" do
    attempts = 0
    assert_raises(ArgumentError) do
      @service.with_retry(max_attempts: 3, base_delay: 0.01, retryable_errors: [TestError]) do
        attempts += 1
        raise ArgumentError, "not retryable"
      end
    end

    assert_equal 1, attempts
  end

  test "with_retry calls on_retry callback" do
    callbacks = []
    attempts = 0

    @service.with_retry(
      max_attempts: 3,
      base_delay: 0.01,
      on_retry: ->(e, attempt, delay) { callbacks << { error: e.message, attempt: attempt } }
    ) do
      attempts += 1
      raise TestError, "fail" if attempts < 3
      "success"
    end

    assert_equal 2, callbacks.length
    assert_equal "fail", callbacks.first[:error]
    assert_equal 1, callbacks.first[:attempt]
  end

  # parse_rate_limit_reset tests
  test "parse_rate_limit_reset extracts reset time from error message" do
    future_time = Time.now.to_i + 60
    error = StandardError.new("Rate limited. Reset at: #{future_time}")

    wait_time = @service.parse_rate_limit_reset(error)

    assert_not_nil wait_time
    assert wait_time > 0
    assert wait_time <= 61  # Allow 1 second variance
  end

  test "parse_rate_limit_reset returns nil for non-rate-limit errors" do
    error = StandardError.new("Some other error")
    assert_nil @service.parse_rate_limit_reset(error)
  end

  test "parse_rate_limit_reset handles past reset times" do
    past_time = Time.now.to_i - 60
    error = StandardError.new("Rate limited. Reset at: #{past_time}")

    wait_time = @service.parse_rate_limit_reset(error)

    # Should return at least 1 second even for past times
    assert_equal 1, wait_time
  end

  # rate_limit_error? detection tests
  test "detects rate limit in error message" do
    error = StandardError.new("Rate limit exceeded")
    assert @service.send(:rate_limit_error?, error)
  end

  test "detects 429 in error message" do
    error = StandardError.new("HTTP 429 Too Many Requests")
    assert @service.send(:rate_limit_error?, error)
  end

  test "does not detect rate limit in normal error" do
    error = StandardError.new("Connection failed")
    assert_not @service.send(:rate_limit_error?, error)
  end

  # transient_error? detection tests
  test "detects timeout errors" do
    error = StandardError.new("Connection timeout")
    assert @service.send(:transient_error?, error)
  end

  test "detects 503 errors" do
    error = StandardError.new("503 Service Unavailable")
    assert @service.send(:transient_error?, error)
  end

  test "does not detect permanent errors as transient" do
    error = StandardError.new("Invalid credentials")
    assert_not @service.send(:transient_error?, error)
  end
end
