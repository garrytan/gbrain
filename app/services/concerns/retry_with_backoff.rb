# Shared concern for retry logic with exponential backoff
# Handles rate limiting and transient errors gracefully
#
# Usage:
#   class MyService
#     include RetryWithBackoff
#
#     def call_api
#       with_retry(max_attempts: 3, base_delay: 2) do
#         api.fetch_data
#       end
#     end
#   end
module RetryWithBackoff
  extend ActiveSupport::Concern

  DEFAULT_MAX_ATTEMPTS = 3
  DEFAULT_BASE_DELAY = 2  # seconds
  DEFAULT_MAX_DELAY = 60  # seconds

  # Execute block with automatic retry and exponential backoff
  # @param max_attempts [Integer] maximum retry attempts (default: 3)
  # @param base_delay [Numeric] initial delay in seconds (default: 2)
  # @param max_delay [Numeric] maximum delay cap in seconds (default: 60)
  # @param retryable_errors [Array<Class>] error classes to retry on (default: all StandardError)
  # @param on_retry [Proc] optional callback called before each retry with (error, attempt, delay)
  # @yield block to execute
  # @return [Object] result of block execution
  # @raise [StandardError] re-raises error after max attempts exhausted
  def with_retry(
    max_attempts: DEFAULT_MAX_ATTEMPTS,
    base_delay: DEFAULT_BASE_DELAY,
    max_delay: DEFAULT_MAX_DELAY,
    retryable_errors: [StandardError],
    on_retry: nil,
    &block
  )
    attempts = 0

    begin
      attempts += 1
      yield
    rescue *retryable_errors => e
      if attempts < max_attempts && should_retry?(e)
        delay = calculate_backoff_delay(e, attempts, base_delay, max_delay)
        on_retry&.call(e, attempts, delay)
        sleep(delay)
        retry
      else
        raise
      end
    end
  end

  # Parse rate limit reset time from error or response
  # @param error [StandardError] the caught error
  # @return [Integer, nil] seconds until reset, or nil if unknown
  def parse_rate_limit_reset(error)
    # Try to extract from error message (X API format)
    if error.message =~ /Reset at: (\d+)/
      reset_timestamp = $1.to_i
      wait_seconds = reset_timestamp - Time.now.to_i
      return [wait_seconds, 1].max
    end

    # Try to extract from response headers
    if error.respond_to?(:response) && error.response
      reset_header = error.response["x-rate-limit-reset"]
      if reset_header
        reset_timestamp = reset_header.to_i
        wait_seconds = reset_timestamp - Time.now.to_i
        return [wait_seconds, 1].max
      end
    end

    nil
  end

  private

  # Determine if error is retryable
  def should_retry?(error)
    # Always retry rate limits
    return true if rate_limit_error?(error)

    # Retry transient network errors
    return true if transient_error?(error)

    # Default: retry
    true
  end

  # Check if error is a rate limit
  def rate_limit_error?(error)
    message = error.message.to_s.downcase
    message.include?("rate limit") ||
      message.include?("too many requests") ||
      message.include?("429")
  end

  # Check if error is transient
  def transient_error?(error)
    message = error.message.to_s.downcase
    message.include?("timeout") ||
      message.include?("connection reset") ||
      message.include?("temporarily unavailable") ||
      message.include?("503") ||
      message.include?("502")
  end

  # Calculate delay for next retry
  def calculate_backoff_delay(error, attempt, base_delay, max_delay)
    # For rate limits, try to use actual reset time
    if rate_limit_error?(error)
      reset_wait = parse_rate_limit_reset(error)
      if reset_wait && reset_wait > 0 && reset_wait < 900  # max 15 min
        return reset_wait + 2  # Small buffer
      end
    end

    # Exponential backoff with jitter
    delay = base_delay * (2 ** (attempt - 1))
    jitter = rand(0.0..0.5) * delay
    [delay + jitter, max_delay].min
  end
end
