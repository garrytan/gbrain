require "test_helper"

class Admin::IdentityBlocksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    IdentityBlock.bust_cache!
  end

  teardown do
    IdentityBlock.bust_cache!
  end

  # ─── Create ──────────────────────────────────────────────

  test "create email block" do
    assert_difference "IdentityBlock.count", 1 do
      post admin_identity_blocks_path, params: {
        identity_block: { value: "spam@evil.com", block_type: "email_block", reason: "Known spammer" }
      }
    end

    block = IdentityBlock.last
    assert_equal "email_block", block.block_type
    assert_equal "spam@evil.com", block.value
    assert_equal @admin.id, block.blocked_by_id
    assert_redirected_to admin_blocks_path
  end

  test "create name block" do
    assert_difference "IdentityBlock.count", 1 do
      post admin_identity_blocks_path, params: {
        identity_block: { value: "new troublemaker", block_type: "name_block", reason: "Troublemaker" }
      }
    end

    assert_equal "name_block", IdentityBlock.last.block_type
    assert_redirected_to admin_blocks_path
  end

  test "create logs audit event" do
    assert_difference "AdminAuditEvent.count", 1 do
      post admin_identity_blocks_path, params: {
        identity_block: { value: "audit@test.com", block_type: "email_block", reason: "Test" }
      }
    end

    event = AdminAuditEvent.last
    assert_equal "identity_block_created", event.action
    assert_equal "audit@test.com", event.metadata["value"]
  end

  test "create with duplicate redirects with error" do
    IdentityBlock.create!(value: "dupe@test.com", block_type: :email_block, blocked_by: @admin)

    assert_no_difference "IdentityBlock.count" do
      post admin_identity_blocks_path, params: {
        identity_block: { value: "dupe@test.com", block_type: "email_block", reason: "Duplicate" }
      }
    end

    assert_redirected_to admin_blocks_path
  end

  # ─── Destroy ──────────────────────────────────────────────

  test "destroy removes identity block" do
    block = IdentityBlock.create!(value: "remove@test.com", block_type: :email_block, blocked_by: @admin)

    assert_difference "IdentityBlock.count", -1 do
      delete admin_identity_block_path(block)
    end

    assert_redirected_to admin_blocks_path
  end

  test "destroy logs audit event" do
    block = IdentityBlock.create!(value: "destroy-audit@test.com", block_type: :email_block, blocked_by: @admin)

    assert_difference "AdminAuditEvent.count", 1 do
      delete admin_identity_block_path(block)
    end

    event = AdminAuditEvent.last
    assert_equal "identity_block_removed", event.action
  end

  # ─── Unified blocks page ──────────────────────────────────

  test "blocks page renders all three sections" do
    IdentityBlock.create!(value: "visible@test.com", block_type: :email_block, blocked_by: @admin)

    get admin_blocks_path
    assert_response :success
    assert_select "h2", "Name & Email Blocks"
    assert_select "h2", "IP Blocks"
    assert_select "h2", "Device Blocks"
    assert_select "code", text: /visible@test\.com/
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
