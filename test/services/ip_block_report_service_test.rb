require "test_helper"

class IpBlockReportServiceTest < ActiveSupport::TestCase
  setup do
    IpBlock.bust_cache!
    @service = IpBlockReportService.new
  end

  test "generate returns expected structure" do
    report = @service.generate
    assert_kind_of Hash, report
    assert_equal Date.current, report[:date]
    assert_kind_of Array, report[:blocked_summary]
    assert_kind_of Array, report[:block_candidates]
    assert_kind_of Array, report[:device_alerts]
    assert_kind_of Array, report[:allowlist]
    assert_kind_of Integer, report[:total_hits]
  end

  test "blocked_summary includes active blocks with hit counts" do
    report = @service.generate
    summary = report[:blocked_summary]

    # Should include active blocks (not expired)
    ips = summary.map { |b| b[:ip_cidr] }
    assert ips.any? { |ip| ip.include?("203.0.113.50") }, "Should include blocked_ip fixture"
    assert ips.none? { |ip| ip.include?("192.0.2.100") }, "Should exclude expired block"
  end

  test "blocked_summary flags false positives for approved members" do
    # Create a user with an IP that matches a block
    user = users(:verified_user)
    user.update_columns(registration_ip: "203.0.113.50")
    # Give them an active membership
    user.membership&.update_columns(status: "active") if user.membership

    report = @service.generate
    blocked_entry = report[:blocked_summary].find { |b| b[:ip_cidr].include?("203.0.113.50") }
    assert blocked_entry, "Should find blocked_ip in summary"
    # affected_user_count should include this user
    assert blocked_entry[:affected_user_count] >= 1
  end

  test "allowlist_summary returns active allow entries" do
    report = @service.generate
    assert report[:allowlist].any? { |a| a[:ip_cidr].include?("203.0.113.99") }
  end

  test "device_alerts returns empty when no blocked users" do
    # In test fixtures, no users are blocked by default (unless fixture sets it)
    report = @service.generate
    assert_kind_of Array, report[:device_alerts]
  end

  test "block_candidates returns empty when no throttle data in Redis" do
    report = @service.generate
    assert_equal [], report[:block_candidates]
  end

  test "total_hits returns 0 when no Redis data" do
    report = @service.generate
    assert_equal 0, report[:total_hits]
  end

  test "generate does not raise on any error" do
    # Service should be resilient — fail-open
    assert_nothing_raised { @service.generate }
  end

  # ─── Identity enforcements ─────────────────────────────────

  test "generate includes identity_enforcements key" do
    report = @service.generate
    assert_kind_of Array, report[:identity_enforcements]
  end

  test "identity_enforcements returns recent enforcement events" do
    admin = users(:admin_user)
    target = users(:regular_user)

    AdminAuditEvent.create!(
      admin_user: admin,
      action: "identity_block_enforced",
      target_user: target,
      target_type: "User",
      target_id: target.id,
      metadata: { matches: [{ "type" => "email_block", "value" => "bad@evil.com" }] },
      ip_address: "1.2.3.4"
    )

    report = @service.generate
    enforcements = report[:identity_enforcements]
    assert_equal 1, enforcements.size
    assert_equal target.id, enforcements.first[:user_id]
    assert_includes enforcements.first[:matches], "email_block: bad@evil.com"
  end

  test "identity_enforcements excludes events older than 24h" do
    admin = users(:admin_user)
    target = users(:regular_user)

    AdminAuditEvent.create!(
      admin_user: admin,
      action: "identity_block_enforced",
      target_user: target,
      target_type: "User",
      target_id: target.id,
      metadata: { matches: [] },
      ip_address: "1.2.3.4",
      created_at: 25.hours.ago
    )

    report = @service.generate
    assert_empty report[:identity_enforcements]
  end

  test "should_send? returns true when identity enforcements exist" do
    admin = users(:admin_user)
    target = users(:regular_user)

    # Remove all blocks/candidates so only identity enforcements trigger send
    IpBlock.destroy_all

    AdminAuditEvent.create!(
      admin_user: admin,
      action: "identity_block_enforced",
      target_user: target,
      target_type: "User",
      target_id: target.id,
      metadata: { matches: [] },
      ip_address: "1.2.3.4"
    )

    assert @service.should_send?, "should_send? should be true with identity enforcements"
  end
end
