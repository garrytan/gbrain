# Shared rate-limiting concern for chat tools and other services.
#
# Provides a cache-increment pattern with nil-initialization handling.
# Include in any class that has a @user instance variable.
#
# Usage:
#   include RateLimiter
#   check_rate_limit!("web_search", max_per_hour: 10)
#
# Raises RateLimiter::LimitExceeded if over limit.
#
module RateLimiter
  class LimitExceeded < StandardError
    attr_reader :scope, :max_per_hour

    def initialize(scope:, max_per_hour:)
      @scope = scope
      @max_per_hour = max_per_hour
      super("Rate limit exceeded for #{scope} (#{max_per_hour} per hour)")
    end
  end

  # Check and increment rate limit for the current user.
  # Raises RateLimiter::LimitExceeded if over the limit.
  def check_rate_limit!(scope, max_per_hour:)
    rate_limit_key = "#{scope}_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"

    current_count = Rails.cache.increment(rate_limit_key, 1, expires_in: 1.hour)
    # Some cache stores return nil on first increment — initialize to 1
    unless current_count
      Rails.cache.write(rate_limit_key, 1, expires_in: 1.hour)
      current_count = 1
    end

    if current_count > max_per_hour
      raise LimitExceeded.new(scope: scope, max_per_hour: max_per_hour)
    end
  end
end
