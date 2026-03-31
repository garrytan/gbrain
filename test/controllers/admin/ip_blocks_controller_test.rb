require "test_helper"

class Admin::IpBlocksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─── Index ─────────────────────────────────────────────────

  test "index renders list of blocks and allows" do
    get admin_blocks_path
    assert_response :success
    # Blocklist entries
    assert_select "code", text: /203\.0\.113\.50/
    assert_select "code", text: /198\.51\.100\.0/
    # Allowlist entry
    assert_select "code", text: /203\.0\.113\.99/
  end

  test "index works with no blocks" do
    IpBlock.destroy_all
    get admin_blocks_path
    assert_response :success
    assert_select "p", text: /No IP blocks configured/
  end

  test "index requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))

    get admin_blocks_path
    assert_response :redirect
  end

  # ─── Create ────────────────────────────────────────────────

  test "create adds a block entry" do
    assert_difference "IpBlock.count", 1 do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "5.6.7.8", block_type: "block", reason: "Spam" }
      }
    end
    assert_redirected_to admin_blocks_path
    follow_redirect!
    assert_select "code", text: /5\.6\.7\.8/
  end

  test "create adds an allow entry" do
    assert_difference "IpBlock.count", 1 do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "5.6.7.9", block_type: "allow", reason: "Office IP" }
      }
    end
    assert_redirected_to admin_blocks_path
    assert_match /Allowlist/, flash[:notice]
  end

  test "create with invalid IP redirects with error" do
    assert_no_difference "IpBlock.count" do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "", block_type: "block", reason: "Spam" }
      }
    end
    assert_redirected_to admin_blocks_path
  end

  test "create rejects private IP" do
    assert_no_difference "IpBlock.count" do
      post admin_ip_blocks_path, params: {
        ip_block: { ip_cidr: "127.0.0.1", block_type: "block", reason: "Test" }
      }
    end
    assert_redirected_to admin_blocks_path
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

  test "create redirects back to referer when present" do
    user = users(:regular_user)
    assert_difference "IpBlock.count", 1 do
      post admin_ip_blocks_path,
        params: { ip_block: { ip_cidr: "5.6.7.11", block_type: "block", reason: "Abuse" } },
        headers: { "HTTP_REFERER" => admin_user_path(user) }
    end
    assert_redirected_to admin_user_path(user)
    assert_match /Block entry created/, flash[:notice]
  end

  test "unified blocks page renders" do
    get admin_blocks_path
    assert_response :success
  end

  # ─── Destroy ───────────────────────────────────────────────

  test "destroy removes a block" do
    block = ip_blocks(:blocked_ip)
    assert_difference "IpBlock.count", -1 do
      delete admin_ip_block_path(block)
    end
    assert_redirected_to admin_blocks_path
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
    assert_response :redirect
    assert IpBlock.exists?(id: block.id)
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
