require "test_helper"

class RateLimiterTest < ActiveSupport::TestCase
  # Test harness: a minimal class that includes the concern
  class RateLimitedService
    include RateLimiter

    def initialize(user:)
      @user = user
    end

    def do_thing(scope: "test", max_per_hour: 5)
      check_rate_limit!(scope, max_per_hour: max_per_hour)
      "ok"
    end
  end

  setup do
    @user = users(:verified_user)
    @service = RateLimitedService.new(user: @user)
    Rails.cache.clear
  end

  # ─────────────────────────────────────────────────────────
  # Under limit
  # ─────────────────────────────────────────────────────────

  test "under limit proceeds without raising" do
    with_caching do
      assert_equal "ok", @service.do_thing
    end
  end

  test "multiple calls under limit all proceed" do
    with_caching do
      4.times { assert_equal "ok", @service.do_thing(max_per_hour: 5) }
    end
  end

  # ─────────────────────────────────────────────────────────
  # Over limit
  # ─────────────────────────────────────────────────────────

  test "over limit raises LimitExceeded" do
    with_caching do
      rate_limit_key = "test_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, 5, expires_in: 1.hour)

      error = assert_raises(RateLimiter::LimitExceeded) do
        @service.do_thing(max_per_hour: 5)
      end

      assert_equal "test", error.scope
      assert_equal 5, error.max_per_hour
      assert_includes error.message, "Rate limit exceeded"
    end
  end

  # ─────────────────────────────────────────────────────────
  # Cache nil initialization
  # ─────────────────────────────────────────────────────────

  test "first call initializes counter to 1 even if cache increment returns nil" do
    with_caching do
      # Simulate a cache store that returns nil on first increment
      Rails.cache.stubs(:increment).returns(nil)

      # Should not raise — initializes to 1, which is under limit of 5
      assert_equal "ok", @service.do_thing(max_per_hour: 5)
    end
  end

  # ─────────────────────────────────────────────────────────
  # User isolation
  # ─────────────────────────────────────────────────────────

  test "different users have separate rate limits" do
    with_caching do
      # Exhaust rate limit for @user
      rate_limit_key = "test_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, 5, expires_in: 1.hour)

      # Other user should still be under limit
      other_user = users(:admin_user)
      other_service = RateLimitedService.new(user: other_user)

      assert_equal "ok", other_service.do_thing(max_per_hour: 5)
    end
  end

  # ─────────────────────────────────────────────────────────
  # Scope isolation
  # ─────────────────────────────────────────────────────────

  test "different scopes have separate rate limits" do
    with_caching do
      # Exhaust rate limit for scope "alpha"
      rate_limit_key = "alpha_rate/user/#{@user.id}/#{Time.current.strftime('%Y%m%d%H')}"
      Rails.cache.write(rate_limit_key, 5, expires_in: 1.hour)

      # Scope "beta" should still be under limit
      assert_equal "ok", @service.do_thing(scope: "beta", max_per_hour: 5)
    end
  end
end
