require "test_helper"

class Admin::IpBlocksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─── Index ─────────────────────────────────────────────────

  test "index renders list of blocks and allows" do
    get admin_ip_blocks_path
    assert_response :success
    # Blocklist entries
    assert_select "code", text: /203\.0\.113\.50/
    assert_select "code", text: /198\.51\.100\.0/
    # Allowlist entry
    assert_select "code", text: /203\.0\.113\.99/
  end

  test "index works with no blocks" do
    IpBlock.destroy_all
    get admin_ip_blocks_path
    assert_response :success
    assert_select "p", text: /No IP blocks configured/
  end

  test "index requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))

    get admin_ip_blocks_path
    assert_response :not_found
  end

  # ─── Create ────────────────────────────────────────────────

  test "create adds a block entry" do
    assert_difference "IpBlock.count", 1 do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "5.6.7.8", block_type: "block", reason: "Spam" }
      }
    end
    assert_redirected_to admin_ip_blocks_path
    follow_redirect!
    assert_select "code", text: /5\.6\.7\.8/
  end

  test "create adds an allow entry" do
    assert_difference "IpBlock.count", 1 do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "5.6.7.9", block_type: "allow", reason: "Office IP" }
      }
    end
    assert_redirected_to admin_ip_blocks_path
    assert_match /Allowlist/, flash[:notice]
  end

  test "create with invalid IP shows errors" do
    assert_no_difference "IpBlock.count" do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "", block_type: "block", reason: "Spam" }
      }
    end
    assert_response :unprocessable_entity
  end

  test "create rejects private IP" do
    assert_no_difference "IpBlock.count" do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "127.0.0.1", block_type: "block", reason: "Test" }
      }
    end
    assert_response :unprocessable_entity
  end

  test "create logs audit event" do
    assert_difference "AdminAuditEvent.count", 1 do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "5.6.7.10", block_type: "block", reason: "Bot" }
      }
    end
    event = AdminAuditEvent.last
    assert_equal "ip_block", event.action
    assert_equal "5.6.7.10", event.metadata["ip_cidr"]
  end

  test "create with prefill populates form" do
    get admin_ip_blocks_path(prefill: "99.88.77.66")
    assert_response :success
    assert_select "input[value='99.88.77.66']"
  end

  # ─── Destroy ───────────────────────────────────────────────

  test "destroy removes a block" do
    block = ip_blocks(:blocked_ip)
    assert_difference "IpBlock.count", -1 do
      delete admin_ip_block_path(block)
    end
    assert_redirected_to admin_ip_blocks_path
  end

  test "destroy logs audit event" do
    block = ip_blocks(:blocked_ip)
    assert_difference "AdminAuditEvent.count", 1 do
      delete admin_ip_block_path(block)
    end
    event = AdminAuditEvent.last
    assert_equal "ip_unblock", event.action
  end

  test "destroy requires admin" do
    block = ip_blocks(:blocked_ip)
    delete session_path
    sign_in_as(users(:verified_user))

    delete admin_ip_block_path(block)
    assert_response :not_found
    assert IpBlock.exists?(id: block.id)
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
