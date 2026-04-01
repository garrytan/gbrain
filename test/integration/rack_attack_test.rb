# frozen_string_literal: true

require "test_helper"

class RackAttackTest < ActionDispatch::IntegrationTest
  setup do
    @original_enabled = Rack::Attack.enabled
    @original_store = Rack::Attack.cache.store
    Rack::Attack.enabled = true
    Rack::Attack.cache.store = ActiveSupport::Cache::MemoryStore.new
    IpBlock.bust_cache!
    DeviceBlock.bust_cache!
  end

  teardown do
    Rack::Attack.enabled = @original_enabled
    Rack::Attack.cache.store = @original_store
    Rack::Attack.reset!
    IpBlock.bust_cache!
    DeviceBlock.bust_cache!
  end

  # ─── FlyClientIpMiddleware ──────────────────────────────────

  test "Fly-Client-IP header normalizes REMOTE_ADDR for the entire stack" do
    admin = users(:admin_user)
    IpBlock.create!(
      ip_cidr: "9.9.9.9/32",
      block_type: :block,
      reason: "test fly ip normalization",
      blocked_by: admin
    )
    IpBlock.bust_cache!

    # Rack::Attack uses req.ip (REMOTE_ADDR) — FlyClientIpMiddleware
    # should set REMOTE_ADDR from Fly-Client-IP so the block works
    # even without the real_ip helper falling back to the header.
    get root_path, headers: { "HTTP_FLY_CLIENT_IP" => "9.9.9.9" }
    assert_response :ok
    assert_equal "", response.body, "Blocked IP via Fly-Client-IP should get stealth empty response"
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

  # ─── Device Blocklist ──────────────────────────────────────

  test "blocked device cookie gets stealth 200 with empty body" do
    admin = users(:admin_user)
    blocked_device_id = "aabbccdd-eeff-0011-2233-445566778899"
    DeviceBlock.create!(
      device_id: blocked_device_id,
      block_type: :block,
      reason: "test device block",
      blocked_by: admin
    )
    DeviceBlock.bust_cache!

    set_signed_device_cookie(blocked_device_id)

    get root_path
    assert_response :ok
    assert_equal "", response.body
  end

  test "request without device cookie passes through device blocklist" do
    # Even with device blocks in DB, no cookie means pass-through
    get root_path
    assert_response :ok
    assert_not_equal "", response.body
  end

  test "allowed device bypasses device blocklist" do
    admin = users(:admin_user)
    device_id = "11223344-5566-7788-99aa-bbccddeeff00"
    DeviceBlock.create!(device_id: device_id, block_type: :block, reason: "block", blocked_by: admin)
    DeviceBlock.create!(device_id: device_id, block_type: :allow, reason: "allow", blocked_by: admin)
    DeviceBlock.bust_cache!

    set_signed_device_cookie(device_id)

    get root_path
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

  private

  # Set a signed device cookie the same way ApplicationController does.
  # Uses ActionDispatch::TestRequest cookie jar to produce the signed value,
  # then sets the raw cookie so it's sent on subsequent requests.
  def set_signed_device_cookie(device_id)
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.device_id] = device_id
      cookies[CookieNames.device_id.to_s] = cookie_jar[CookieNames.device_id]
    end
  end
end
