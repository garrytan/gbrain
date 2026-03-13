require "test_helper"

class DeviceBlockTest < ActiveSupport::TestCase
  setup do
    DeviceBlock.bust_cache!
  end

  # ─── Validations ───────────────────────────────────────────

  test "valid block saves" do
    block = DeviceBlock.new(device_id: "abcdef01-2345-6789-abcd-ef0123456789", block_type: :block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "invalid UUID rejected" do
    block = DeviceBlock.new(device_id: "not-a-uuid", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:device_id].any? { |e| e.include?("UUID") }
  end

  test "blank device_id rejected" do
    block = DeviceBlock.new(device_id: "", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "duplicate device_id + block_type rejected" do
    block = DeviceBlock.new(device_id: "deadbeef-1234-5678-9abc-def012345678", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:device_id].any? { |e| e.include?("already has") }
  end

  test "same device_id with different block_type is valid" do
    allow = DeviceBlock.new(device_id: "deadbeef-1234-5678-9abc-def012345678", block_type: :allow, blocked_by: users(:admin_user))
    assert allow.valid?
  end

  # ─── Scopes ────────────────────────────────────────────────

  test "active scope excludes expired entries" do
    active = DeviceBlock.active
    assert_includes active, device_blocks(:blocked_device)
    assert_includes active, device_blocks(:expiring_device_block)
    assert_not_includes active, device_blocks(:expired_device_block)
  end

  test "blocks scope returns active block entries" do
    blocks = DeviceBlock.blocks
    assert_includes blocks, device_blocks(:blocked_device)
    assert_not_includes blocks, device_blocks(:allowed_device)
    assert_not_includes blocks, device_blocks(:expired_device_block)
  end

  test "allows scope returns active allow entries" do
    allows = DeviceBlock.allows
    assert_includes allows, device_blocks(:allowed_device)
    assert_not_includes allows, device_blocks(:blocked_device)
  end

  # ─── match_block ───────────────────────────────────────────

  test "match_block returns BlockMatch for blocked device" do
    result = DeviceBlock.match_block("deadbeef-1234-5678-9abc-def012345678")
    assert_instance_of DeviceBlock::BlockMatch, result
    assert_equal device_blocks(:blocked_device).id, result.id
    assert_equal "deadbeef-1234-5678-9abc-def012345678", result.device_id
  end

  test "match_block returns nil for non-blocked device" do
    assert_nil DeviceBlock.match_block("ffffffff-ffff-ffff-ffff-ffffffffffff")
  end

  test "match_block returns nil for blank device_id" do
    assert_nil DeviceBlock.match_block(nil)
    assert_nil DeviceBlock.match_block("")
  end

  test "match_block returns nil for allowlisted device" do
    # Block and allow the same device — allowlist wins
    DeviceBlock.create!(device_id: "99998888-7777-6666-5555-444433332222", block_type: :block, blocked_by: users(:admin_user))
    DeviceBlock.bust_cache!

    assert_nil DeviceBlock.match_block("99998888-7777-6666-5555-444433332222")
  end

  test "match_block skips expired blocks" do
    assert_nil DeviceBlock.match_block("11112222-3333-4444-5555-666677778888") # expired fixture
  end

  test "match_block includes non-expired blocks" do
    assert DeviceBlock.match_block("aaaabbbb-cccc-dddd-eeee-ffff00001111") # expiring fixture (expires tomorrow)
  end

  test "match_block fails open on exception" do
    # Force an error in the cached_lists path by stubbing Rails.cache.fetch to raise
    Rails.cache.stubs(:fetch).raises(StandardError, "cache broken")
    assert_nil DeviceBlock.match_block("deadbeef-1234-5678-9abc-def012345678")
  end

  test "blocked? returns boolean" do
    assert DeviceBlock.blocked?("deadbeef-1234-5678-9abc-def012345678")
    assert_not DeviceBlock.blocked?("ffffffff-ffff-ffff-ffff-ffffffffffff")
  end

  # ─── Cache busting ────────────────────────────────────────

  test "creating a block busts cache" do
    new_device = "12345678-abcd-ef01-2345-678901234567"
    # Warm cache
    DeviceBlock.match_block(new_device)
    assert_nil DeviceBlock.match_block(new_device)

    # Create new block
    DeviceBlock.create!(device_id: new_device, block_type: :block, blocked_by: users(:admin_user))

    # Should now be blocked (cache was busted by after_commit)
    assert DeviceBlock.blocked?(new_device)
  end

  test "destroying a block busts cache" do
    assert DeviceBlock.blocked?("deadbeef-1234-5678-9abc-def012345678")
    device_blocks(:blocked_device).destroy!
    assert_not DeviceBlock.blocked?("deadbeef-1234-5678-9abc-def012345678")
  end

  # ─── affected_users_by_block ──────────────────────────────

  test "affected_users_by_block returns empty hash for blank input" do
    assert_equal({}, DeviceBlock.affected_users_by_block([]))
    assert_equal({}, DeviceBlock.affected_users_by_block(nil))
  end

  # ─── HitCounter ────────────────────────────────────────────

  test "HitCounter increment and counts_for" do
    skip "Redis not available" unless redis_available?
    block = device_blocks(:blocked_device)
    DeviceBlock::HitCounter.increment(block.id, device_id: "deadbeef-1234-5678-9abc-def012345678", user_agent: "TestBot/1.0", path: "/")
    DeviceBlock::HitCounter.increment(block.id, device_id: "deadbeef-1234-5678-9abc-def012345678", user_agent: "TestBot/1.0", path: "/about")

    counts = DeviceBlock::HitCounter.counts_for([block.id], hours: 1)
    assert_equal 2, counts[block.id]
  end

  test "HitCounter counts_for returns 0 for blocks with no hits" do
    skip "Redis not available" unless redis_available?
    counts = DeviceBlock::HitCounter.counts_for([999_999], hours: 1)
    assert_equal 0, counts[999_999]
  end

  test "HitCounter top_devices returns sorted devices" do
    skip "Redis not available" unless redis_available?
    block = device_blocks(:blocked_device)
    3.times { DeviceBlock::HitCounter.increment(block.id, device_id: "aaaa-1111") }
    1.times { DeviceBlock::HitCounter.increment(block.id, device_id: "bbbb-2222") }

    top = DeviceBlock::HitCounter.top_devices(block.id, hours: 1)
    assert_equal 2, top.size
    assert_equal "aaaa-1111", top.first[:device_id]
    assert_equal 3, top.first[:count]
  end

  test "HitCounter sample_metadata returns first sample" do
    skip "Redis not available" unless redis_available?
    block = device_blocks(:blocked_device)
    DeviceBlock::HitCounter.increment(block.id, device_id: "deadbeef-1234-5678-9abc-def012345678", user_agent: "FirstBot/1.0", path: "/login")
    DeviceBlock::HitCounter.increment(block.id, device_id: "deadbeef-1234-5678-9abc-def012345678", user_agent: "SecondBot/1.0", path: "/signup")

    meta = DeviceBlock::HitCounter.sample_metadata(block.id, hours: 1)
    assert_equal "FirstBot/1.0", meta[:user_agent]
    assert_equal "/login", meta[:path]
  end

  test "HitCounter returns empty/nil gracefully when Redis has no data" do
    assert_equal({}, DeviceBlock::HitCounter.counts_for([], hours: 1))
    assert_equal [], DeviceBlock::HitCounter.top_devices(999_999, hours: 1)
    assert_nil DeviceBlock::HitCounter.sample_metadata(999_999, hours: 1)
  end

  private

  def redis_available?
    REDIS_POOL.with { |r| r.respond_to?(:ping) && r.ping == "PONG" }
  rescue
    false
  end
end
