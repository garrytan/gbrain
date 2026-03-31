require "test_helper"

class Admin::DeviceBlocksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    DeviceBlock.bust_cache!
  end

  teardown do
    DeviceBlock.bust_cache!
  end

  # ─── Index ───────────────────────────────────────────────

  test "unified blocks page renders device section" do
    get admin_blocks_path
    assert_response :success
    assert_select "h2", "Device Blocks"
  end

  # ─── Create ──────────────────────────────────────────────

  test "create block entry" do
    assert_difference "DeviceBlock.count", 1 do
      post admin_device_blocks_path, params: {
        device_block: {
          device_id: "12345678-abcd-ef01-2345-678901234567",
          block_type: "block",
          reason: "Spam"
        }
      }
    end

    block = DeviceBlock.last
    assert_equal "block", block.block_type
    assert_equal "12345678-abcd-ef01-2345-678901234567", block.device_id
    assert_equal "Spam", block.reason
    assert_equal @admin.id, block.blocked_by_id
    assert_redirected_to admin_blocks_path
  end

  test "create allow entry" do
    assert_difference "DeviceBlock.count", 1 do
      post admin_device_blocks_path, params: {
        device_block: {
          device_id: "aabbccdd-eeff-0011-2233-445566778899",
          block_type: "allow",
          reason: "Known safe device"
        }
      }
    end

    assert_equal "allow", DeviceBlock.last.block_type
  end

  test "create with invalid UUID redirects with error" do
    assert_no_difference "DeviceBlock.count" do
      post admin_device_blocks_path, params: {
        device_block: {
          device_id: "not-a-uuid",
          block_type: "block",
          reason: "Spam"
        }
      }
    end

    assert_redirected_to admin_blocks_path
  end

  test "create duplicate device_id + block_type redirects with error" do
    assert_no_difference "DeviceBlock.count" do
      post admin_device_blocks_path, params: {
        device_block: {
          device_id: device_blocks(:blocked_device).device_id,
          block_type: "block",
          reason: "Duplicate"
        }
      }
    end

    assert_redirected_to admin_blocks_path
  end

  test "create redirects back when referer is present" do
    post admin_device_blocks_path, params: {
      device_block: {
        device_id: "ffeeddcc-bbaa-9988-7766-554433221100",
        block_type: "block",
        reason: "VPN Hopper"
      }
    }, headers: { "HTTP_REFERER" => admin_user_path(users(:regular_user)) }

    assert_redirected_to admin_user_path(users(:regular_user))
    assert_match /Block entry created/, flash[:notice]
  end

  # ─── Destroy ─────────────────────────────────────────────

  test "destroy removes block entry" do
    block = device_blocks(:blocked_device)
    assert_difference "DeviceBlock.count", -1 do
      delete admin_device_block_path(block)
    end

    assert_redirected_to admin_blocks_path
  end

  # ─── Non-admin access ───────────────────────────────────

  test "non-admin cannot access blocks page" do
    sign_in_as(users(:regular_user))
    get admin_blocks_path
    assert_redirected_to root_path
  end
end
