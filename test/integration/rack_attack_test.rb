# frozen_string_literal: true

require "test_helper"

class RackAttackTest < ActionDispatch::IntegrationTest
  setup do
    @original_enabled = Rack::Attack.enabled
    @original_store = Rack::Attack.cache.store
    Rack::Attack.enabled = true
    Rack::Attack.cache.store = ActiveSupport::Cache::MemoryStore.new
    IpBlock.bust_cache!
  end

  teardown do
    Rack::Attack.enabled = @original_enabled
    Rack::Attack.cache.store = @original_store
    Rack::Attack.reset!
    IpBlock.bust_cache!
  end

  # ─── Blocklist ─────────────────────────────────────────────

  test "blocked IP gets stealth 200 with empty body" do
    admin = users(:admin_user)
    IpBlock.create!(
      ip_cidr: "6.6.6.6/32",
      block_type: :block,
      reason: "test block",
      blocked_by: admin
    )
    IpBlock.bust_cache!

    get root_path, headers: { "HTTP_FLY_CLIENT_IP" => "6.6.6.6" }
    assert_response :ok
    assert_equal "", response.body
  end

  test "allowlisted IP bypasses blocklist" do
    admin = users(:admin_user)
    IpBlock.create!(
      ip_cidr: "7.7.7.0/24",
      block_type: :block,
      reason: "block subnet",
      blocked_by: admin
    )
    IpBlock.create!(
      ip_cidr: "7.7.7.42/32",
      block_type: :allow,
      reason: "allow specific IP",
      blocked_by: admin
    )
    IpBlock.bust_cache!

    get root_path, headers: { "HTTP_FLY_CLIENT_IP" => "7.7.7.42" }
    # Should NOT be blocked — allowlist overrides
    assert_not_equal "", response.body
  end

  # ─── Throttling ────────────────────────────────────────────

  test "throttled IP gets 429 with Retry-After header" do
    # Login throttle: 5 per 20 seconds
    6.times do
      post session_path,
        params: { email_address: "test@example.com", password: "wrong" },
        headers: { "HTTP_FLY_CLIENT_IP" => "8.8.8.8" }
    end

    assert_equal 429, response.status
    assert response.headers["Retry-After"].present?
  end
end
