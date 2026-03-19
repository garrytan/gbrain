require "test_helper"

class IdentityBlockEnforcerTest < ActiveSupport::TestCase
  setup do
    IdentityBlock.bust_cache!
    IpBlock.bust_cache!
    DeviceBlock.bust_cache!
    @admin = users(:admin_user)
  end

  test "enforce returns false when no blocks match" do
    user = User.create!(email_address: "clean@example.com", name: "Clean Person")
    enforcer = IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890")

    assert_not enforcer.enforce
    assert_not user.reload.blocked?
  end

  test "enforce blocks user on email match" do
    IdentityBlock.create!(value: "trap@evil.com", block_type: :email_block,
      blocked_by: @admin, reason: "Known bad actor")

    user = User.create!(email_address: "trap@evil.com", name: "Some Person")
    enforcer = IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890")

    assert enforcer.enforce
    assert user.reload.blocked?
  end

  test "enforce blocks user on name match" do
    IdentityBlock.create!(value: "evil person", block_type: :name_block,
      blocked_by: @admin, reason: "Known troublemaker")

    user = User.create!(email_address: "new@example.com", name: "Evil Person Jr")
    enforcer = IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890")

    assert enforcer.enforce
    assert user.reload.blocked?
  end

  test "enforce creates device block" do
    IdentityBlock.create!(value: "device-test@evil.com", block_type: :email_block,
      blocked_by: @admin)

    user = User.create!(email_address: "device-test@evil.com", name: "Device Person")

    assert_difference "DeviceBlock.count", 1 do
      IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "b2c3d4e5-f6a7-8901-bcde-f12345678901").enforce
    end

    assert DeviceBlock.blocked?("b2c3d4e5-f6a7-8901-bcde-f12345678901")
  end

  test "enforce creates IP block" do
    IdentityBlock.create!(value: "ip-test@evil.com", block_type: :email_block,
      blocked_by: @admin)

    user = User.create!(email_address: "ip-test@evil.com", name: "IP Person")

    assert_difference "IpBlock.count", 1 do
      IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "c3d4e5f6-a7b8-9012-cdef-123456789012").enforce
    end

    assert IpBlock.blocked?("203.0.113.1")
  end

  test "enforce creates audit event with match details" do
    IdentityBlock.create!(value: "audit@evil.com", block_type: :email_block,
      blocked_by: @admin)

    user = User.create!(email_address: "audit@evil.com", name: "Auditable Person")

    assert_difference "AdminAuditEvent.count", 1 do
      IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "d4e5f6a7-b8c9-0123-defa-234567890123").enforce
    end

    event = AdminAuditEvent.last
    assert_equal "identity_block_enforced", event.action
    assert_equal @admin, event.admin_user
    assert_equal user.id, event.target_id
    assert event.metadata["matches"].any? { |m| m["value"] == "audit@evil.com" }
    assert_equal "203.0.113.1", event.metadata["ip"]
    assert_equal "d4e5f6a7", event.metadata["device_id"]
  end

  test "enforce still blocks user when device block fails" do
    IdentityBlock.create!(value: "resilient@evil.com", block_type: :email_block,
      blocked_by: @admin)

    user = User.create!(email_address: "resilient@evil.com", name: "Resilient Person")

    # nil device_id — DeviceBlock.create! would fail
    assert IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: nil).enforce
    assert user.reload.blocked?
  end

  test "enforce still blocks user when IP block fails (private IP)" do
    IdentityBlock.create!(value: "private-ip@evil.com", block_type: :email_block,
      blocked_by: @admin)

    user = User.create!(email_address: "private-ip@evil.com", name: "Private IP Person")

    # 127.0.0.1 is private — IpBlock will reject it
    assert IdentityBlockEnforcer.new(user, ip: "127.0.0.1", device_id: "e5f6a7b8-c9d0-1234-efab-345678901234").enforce
    assert user.reload.blocked?
  end

  test "enforce skips device block when device already blocked" do
    IdentityBlock.create!(value: "dup-device@evil.com", block_type: :email_block,
      blocked_by: @admin)
    DeviceBlock.create!(device_id: "f6a7b8c9-d0e1-2345-fabc-456789012345", block_type: :block,
      reason: "Pre-existing", blocked_by: @admin)
    DeviceBlock.bust_cache!

    user = User.create!(email_address: "dup-device@evil.com", name: "Dup Device Person")

    assert_no_difference "DeviceBlock.count" do
      IdentityBlockEnforcer.new(user, ip: "203.0.113.1", device_id: "f6a7b8c9-d0e1-2345-fabc-456789012345").enforce
    end
  end

  test "enforce skips IP block when IP already blocked" do
    IdentityBlock.create!(value: "dup-ip@evil.com", block_type: :email_block,
      blocked_by: @admin)
    IpBlock.create!(ip_cidr: "203.0.113.99", block_type: :block,
      reason: "Pre-existing", blocked_by: @admin)
    IpBlock.bust_cache!

    user = User.create!(email_address: "dup-ip@evil.com", name: "Dup IP Person")

    assert_no_difference "IpBlock.count" do
      IdentityBlockEnforcer.new(user, ip: "203.0.113.99", device_id: "a7b8c9d0-e1f2-3456-abcd-567890123456").enforce
    end
  end
end
