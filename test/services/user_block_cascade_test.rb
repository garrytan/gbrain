require "test_helper"

class UserBlockCascadeTest < ActiveSupport::TestCase
  setup do
    DeviceBlock.bust_cache!
    IpBlock.bust_cache!
    @admin = users(:admin_user)

    # AdminAuditEvent.log! requires Current.session
    Current.session = @admin.sessions.create!
  end

  teardown do
    Current.session = nil
  end

  # ─────────────────────────────────────────────────
  # Block — device cascade
  # ─────────────────────────────────────────────────

  test "block creates device blocks for user's devices" do
    user = users(:regular_user)
    device = device_fingerprints(:device_one)

    result = UserBlockCascade.new(user, blocked_by: @admin).block

    assert user.reload.blocked?
    db = DeviceBlock.find_by(device_id: device.device_id, blocked_user_id: user.id)
    assert db, "Should create a DeviceBlock linked to the blocked user"
    assert_equal "block", db.block_type
    assert_equal @admin, db.blocked_by
    assert_includes db.reason, user.email_address
    assert_equal 1, result[:device_count]
  end

  test "block skips already-blocked devices" do
    user = users(:regular_user)
    device = device_fingerprints(:device_one)
    DeviceBlock.create!(device_id: device.device_id, block_type: :block, reason: "pre-existing", blocked_by: @admin)
    DeviceBlock.bust_cache!

    assert_no_difference "DeviceBlock.count" do
      UserBlockCascade.new(user, blocked_by: @admin).block
    end

    assert user.reload.blocked?, "User should still be blocked even if device was already blocked"
  end

  test "block handles user with no devices" do
    user = users(:applicant_user)
    assert user.device_fingerprints.empty?

    assert_no_difference "DeviceBlock.count" do
      result = UserBlockCascade.new(user, blocked_by: @admin).block
      assert_equal 0, result[:device_count]
    end

    assert user.reload.blocked?
  end

  # ─────────────────────────────────────────────────
  # Block — IP cascade
  # ─────────────────────────────────────────────────

  test "block creates IP blocks for user's known IPs" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1", last_sign_in_ip: "198.51.100.2")

    result = UserBlockCascade.new(user, blocked_by: @admin).block

    assert IpBlock.find_by(ip_cidr: "198.51.100.1", blocked_user_id: user.id)
    assert IpBlock.find_by(ip_cidr: "198.51.100.2", blocked_user_id: user.id)
    assert_equal 2, result[:ip_count]
  end

  test "block skips already-blocked IPs" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")
    IpBlock.create!(ip_cidr: "198.51.100.1", block_type: :block, reason: "pre-existing", blocked_by: @admin)
    IpBlock.bust_cache!

    assert_no_difference "IpBlock.count" do
      UserBlockCascade.new(user, blocked_by: @admin).block
    end

    assert user.reload.blocked?
  end

  test "block deduplicates IPs" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1", last_sign_in_ip: "198.51.100.1")

    assert_difference "IpBlock.count", 1 do
      UserBlockCascade.new(user, blocked_by: @admin).block
    end
  end

  test "block handles private IP gracefully" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "192.168.1.1", last_sign_in_ip: nil)

    assert_no_difference "IpBlock.count" do
      UserBlockCascade.new(user, blocked_by: @admin).block
    end

    assert user.reload.blocked?, "User should still be blocked even with private IP"
  end

  # ─────────────────────────────────────────────────
  # Block — return value + audit
  # ─────────────────────────────────────────────────

  test "block returns device and IP counts" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")

    result = UserBlockCascade.new(user, blocked_by: @admin).block

    assert_equal 1, result[:device_count]
    assert_equal 1, result[:ip_count]
  end

  test "block creates audit event" do
    user = users(:regular_user)

    assert_difference "AdminAuditEvent.count", 1 do
      UserBlockCascade.new(user, blocked_by: @admin).block
    end

    event = AdminAuditEvent.last
    assert_equal "block_user", event.action
    assert_equal user.id, event.target_id
  end

  # ─────────────────────────────────────────────────
  # Unblock — cascade cleanup
  # ─────────────────────────────────────────────────

  test "unblock removes device blocks created by user block" do
    user = users(:regular_user)
    UserBlockCascade.new(user, blocked_by: @admin).block
    assert DeviceBlock.where(blocked_user_id: user.id).exists?

    UserBlockCascade.new(user, blocked_by: @admin).unblock

    assert_not DeviceBlock.where(blocked_user_id: user.id).exists?
    assert_not user.reload.blocked?
  end

  test "unblock removes IP blocks created by user block" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")
    UserBlockCascade.new(user, blocked_by: @admin).block
    assert IpBlock.where(blocked_user_id: user.id).exists?

    UserBlockCascade.new(user, blocked_by: @admin).unblock

    assert_not IpBlock.where(blocked_user_id: user.id).exists?
  end

  test "unblock preserves manually created device blocks" do
    user = users(:regular_user)
    device = device_fingerprints(:device_one)
    manual_block = DeviceBlock.create!(device_id: device.device_id, block_type: :block, reason: "manual", blocked_by: @admin)
    DeviceBlock.bust_cache!

    # Block and unblock user — manual block should survive
    UserBlockCascade.new(user, blocked_by: @admin).block
    UserBlockCascade.new(user, blocked_by: @admin).unblock

    assert DeviceBlock.exists?(manual_block.id), "Manual device block should not be removed by unblock"
  end

  test "unblock preserves manually created IP blocks" do
    user = users(:regular_user)
    user.update_columns(registration_ip: "198.51.100.1")
    manual_block = IpBlock.create!(ip_cidr: "198.51.100.1", block_type: :block, reason: "manual", blocked_by: @admin)
    IpBlock.bust_cache!

    # Block will skip this IP (already blocked), unblock should not remove it
    UserBlockCascade.new(user, blocked_by: @admin).block
    UserBlockCascade.new(user, blocked_by: @admin).unblock

    assert IpBlock.exists?(manual_block.id), "Manual IP block should not be removed by unblock"
  end

  test "unblock re-attributes shared device block to other blocked user" do
    user_a = users(:regular_user)
    user_b = users(:applicant_user)

    # Both users share device_one (user_a already has sighting via fixture)
    DeviceSighting.create!(device_fingerprint: device_fingerprints(:device_one), user: user_b, ip_address: "203.0.113.50")

    # Block user A — creates device block pointing to A
    UserBlockCascade.new(user_a, blocked_by: @admin).block
    db = DeviceBlock.find_by(blocked_user_id: user_a.id)
    assert db

    # Block user B — device already blocked (RecordNotUnique), so B has no device block
    UserBlockCascade.new(user_b, blocked_by: @admin).block

    # Unblock user A — device block should be re-attributed to B (who is still blocked)
    UserBlockCascade.new(user_a, blocked_by: @admin).unblock

    db.reload
    assert_equal user_b.id, db.blocked_user_id, "Device block should be re-attributed to other blocked user"
  end

  test "unblock re-attributes shared IP block to other blocked user" do
    user_a = users(:regular_user)
    user_b = users(:applicant_user)

    # Both users share the same IP
    user_a.update_columns(registration_ip: "198.51.100.50")
    user_b.update_columns(registration_ip: "198.51.100.50")

    # Block user A — creates IP block pointing to A
    UserBlockCascade.new(user_a, blocked_by: @admin).block
    ib = IpBlock.find_by(blocked_user_id: user_a.id, ip_cidr: "198.51.100.50")
    assert ib

    # Block user B — IP already blocked (RecordNotUnique), so B has no IP block
    UserBlockCascade.new(user_b, blocked_by: @admin).block

    # Unblock user A — IP block should be re-attributed to B
    UserBlockCascade.new(user_a, blocked_by: @admin).unblock

    ib.reload
    assert_equal user_b.id, ib.blocked_user_id, "IP block should be re-attributed to other blocked user"
  end

  test "unblock creates audit event" do
    user = users(:regular_user)
    UserBlockCascade.new(user, blocked_by: @admin).block

    assert_difference "AdminAuditEvent.count", 1 do
      UserBlockCascade.new(user, blocked_by: @admin).unblock
    end

    event = AdminAuditEvent.last
    assert_equal "unblock_user", event.action
    assert_equal user.id, event.target_id
  end

  # ─── membership sync ─────────────────────────────────────

  test "block syncs membership status to blocked" do
    user = users(:verified_user)
    assert_equal "active", user.membership.status

    UserBlockCascade.new(user, blocked_by: @admin).block
    assert_equal "blocked", user.membership.reload.status
    assert_equal "active", user.membership.status_before_block
  end

  test "unblock restores membership status from status_before_block" do
    user = users(:verified_user)
    UserBlockCascade.new(user, blocked_by: @admin).block
    assert_equal "blocked", user.membership.reload.status

    UserBlockCascade.new(user, blocked_by: @admin).unblock
    assert_equal "active", user.membership.reload.status
    assert_nil user.membership.status_before_block
  end
end
