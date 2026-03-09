require "test_helper"

class IpBlockTest < ActiveSupport::TestCase
  setup do
    IpBlock.bust_cache!
  end

  # ─── Validations ───────────────────────────────────────────

  test "valid block saves" do
    block = IpBlock.new(ip_cidr: "8.8.8.8", block_type: :block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "valid CIDR block saves" do
    block = IpBlock.new(ip_cidr: "8.8.8.0/24", block_type: :block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "valid IPv6 block saves" do
    block = IpBlock.new(ip_cidr: "2607:f8b0:4004:800::200e", block_type: :block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "invalid IP rejected" do
    # inet type casts invalid strings to nil, so presence validation catches it
    block = IpBlock.new(ip_cidr: "not-an-ip", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:ip_cidr].any?
  end

  test "blank ip_cidr rejected" do
    block = IpBlock.new(ip_cidr: "", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "duplicate ip_cidr + block_type rejected" do
    block = IpBlock.new(ip_cidr: "203.0.113.50", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:ip_cidr].any? { |e| e.include?("already has") }
  end

  test "same ip_cidr with different block_type is valid" do
    # 203.0.113.50 exists as block in fixtures, allow should be OK
    allow = IpBlock.new(ip_cidr: "203.0.113.50", block_type: :allow, blocked_by: users(:admin_user))
    assert allow.valid?
  end

  test "strips whitespace from ip_cidr" do
    block = IpBlock.new(ip_cidr: "  8.8.4.4  ", block_type: :block, blocked_by: users(:admin_user))
    block.valid?
    assert_equal "8.8.4.4", block.ip_cidr.to_s
  end

  # ─── Private IP rejection ─────────────────────────────────

  test "rejects loopback 127.0.0.1" do
    block = IpBlock.new(ip_cidr: "127.0.0.1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:ip_cidr].any? { |e| e.include?("private") }
  end

  test "rejects 10.0.0.0/8 private range" do
    block = IpBlock.new(ip_cidr: "10.0.0.1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "rejects 172.16.0.0/12 private range" do
    block = IpBlock.new(ip_cidr: "172.16.0.1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "rejects 192.168.0.0/16 private range" do
    block = IpBlock.new(ip_cidr: "192.168.1.1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "rejects IPv6 loopback ::1" do
    block = IpBlock.new(ip_cidr: "::1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "rejects Fly.io internal fdaa::/16" do
    block = IpBlock.new(ip_cidr: "fdaa::1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "rejects link-local fe80::/10" do
    block = IpBlock.new(ip_cidr: "fe80::1", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "rejects private subnet range that encompasses private IPs" do
    block = IpBlock.new(ip_cidr: "10.0.0.0/8", block_type: :block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  # ─── Scopes ────────────────────────────────────────────────

  test "active scope excludes expired entries" do
    active = IpBlock.active
    assert_includes active, ip_blocks(:blocked_ip)
    assert_includes active, ip_blocks(:expiring_block)
    assert_not_includes active, ip_blocks(:expired_block)
  end

  test "blocks scope returns active block entries" do
    blocks = IpBlock.blocks
    assert_includes blocks, ip_blocks(:blocked_ip)
    assert_not_includes blocks, ip_blocks(:allowed_ip)
    assert_not_includes blocks, ip_blocks(:expired_block)
  end

  test "allows scope returns active allow entries" do
    allows = IpBlock.allows
    assert_includes allows, ip_blocks(:allowed_ip)
    assert_not_includes allows, ip_blocks(:blocked_ip)
  end

  # ─── match_block ───────────────────────────────────────────

  test "match_block returns BlockMatch for blocked IP" do
    result = IpBlock.match_block("203.0.113.50")
    assert_instance_of IpBlock::BlockMatch, result
    assert_equal ip_blocks(:blocked_ip).id, result.id
    assert_equal "203.0.113.50", result.ip_cidr
  end

  test "match_block returns BlockMatch for IP in blocked subnet" do
    result = IpBlock.match_block("198.51.100.42")
    assert_instance_of IpBlock::BlockMatch, result
    assert_equal ip_blocks(:blocked_subnet).id, result.id
  end

  test "match_block returns nil for non-blocked IP" do
    assert_nil IpBlock.match_block("1.1.1.1")
  end

  test "match_block returns nil for blank IP" do
    assert_nil IpBlock.match_block(nil)
    assert_nil IpBlock.match_block("")
  end

  test "match_block returns nil for allowlisted IP (allowlist overrides)" do
    # First block a range that includes the allowed IP
    IpBlock.create!(ip_cidr: "203.0.113.0/24", block_type: :block, blocked_by: users(:admin_user))
    IpBlock.bust_cache!

    # 203.0.113.99 is in the allowed fixtures
    assert_nil IpBlock.match_block("203.0.113.99")
    # But 203.0.113.50 is specifically blocked (and not allowlisted)
    assert IpBlock.match_block("203.0.113.50")
  end

  test "match_block skips expired blocks" do
    assert_nil IpBlock.match_block("192.0.2.100") # expired_block fixture
  end

  test "match_block includes non-expired blocks" do
    assert IpBlock.match_block("192.0.2.99") # expiring_block fixture (expires tomorrow)
  end

  test "match_block fails open on invalid IP" do
    assert_nil IpBlock.match_block("not-a-valid-ip")
  end

  test "blocked? returns boolean" do
    assert IpBlock.blocked?("203.0.113.50")
    assert_not IpBlock.blocked?("1.1.1.1")
  end

  # ─── subnet_for ────────────────────────────────────────────

  test "subnet_for IPv4 returns /24" do
    assert_equal "1.2.3.0/24", IpBlock.subnet_for("1.2.3.4")
  end

  test "subnet_for IPv6 returns /48" do
    result = IpBlock.subnet_for("2001:db8:abcd::1")
    assert_equal "2001:db8:abcd::/48", result
  end

  test "subnet_for nil returns nil" do
    assert_nil IpBlock.subnet_for(nil)
  end

  test "subnet_for invalid IP returns nil" do
    assert_nil IpBlock.subnet_for("not-an-ip")
  end

  # ─── Cache busting ────────────────────────────────────────

  test "creating a block busts cache" do
    # Warm cache
    IpBlock.match_block("8.8.8.8")
    assert_nil IpBlock.match_block("8.8.8.8")

    # Create new block
    IpBlock.create!(ip_cidr: "8.8.8.8", block_type: :block, blocked_by: users(:admin_user))

    # Should now be blocked (cache was busted by after_commit)
    assert IpBlock.blocked?("8.8.8.8")
  end

  test "destroying a block busts cache" do
    assert IpBlock.blocked?("203.0.113.50")
    ip_blocks(:blocked_ip).destroy!
    assert_not IpBlock.blocked?("203.0.113.50")
  end

  # ─── HitCounter ────────────────────────────────────────────
  # These tests require a real Redis connection (NullPool silently no-ops).

  test "HitCounter increment and counts_for" do
    skip "Redis not available" unless redis_available?
    block = ip_blocks(:blocked_ip)
    IpBlock::HitCounter.increment(block.id, ip: "203.0.113.50", user_agent: "TestBot/1.0", path: "/")
    IpBlock::HitCounter.increment(block.id, ip: "203.0.113.50", user_agent: "TestBot/1.0", path: "/about")
    IpBlock::HitCounter.increment(block.id, ip: "203.0.113.51", user_agent: "TestBot/2.0", path: "/login")

    counts = IpBlock::HitCounter.counts_for([block.id], hours: 1)
    assert_equal 3, counts[block.id]
  end

  test "HitCounter counts_for returns 0 for blocks with no hits" do
    skip "Redis not available" unless redis_available?
    counts = IpBlock::HitCounter.counts_for([999_999], hours: 1)
    assert_equal 0, counts[999_999]
  end

  test "HitCounter top_ips returns sorted IPs" do
    skip "Redis not available" unless redis_available?
    block = ip_blocks(:blocked_ip)
    3.times { IpBlock::HitCounter.increment(block.id, ip: "203.0.113.50") }
    1.times { IpBlock::HitCounter.increment(block.id, ip: "203.0.113.51") }

    top = IpBlock::HitCounter.top_ips(block.id, hours: 1)
    assert_equal 2, top.size
    assert_equal "203.0.113.50", top.first[:ip]
    assert_equal 3, top.first[:count]
    assert_equal "203.0.113.51", top.last[:ip]
    assert_equal 1, top.last[:count]
  end

  test "HitCounter sample_metadata returns first sample" do
    skip "Redis not available" unless redis_available?
    block = ip_blocks(:blocked_ip)
    IpBlock::HitCounter.increment(block.id, ip: "203.0.113.50", user_agent: "FirstBot/1.0", path: "/login")
    IpBlock::HitCounter.increment(block.id, ip: "203.0.113.50", user_agent: "SecondBot/1.0", path: "/signup")

    meta = IpBlock::HitCounter.sample_metadata(block.id, hours: 1)
    assert_equal "FirstBot/1.0", meta[:user_agent]
    assert_equal "/login", meta[:path]
  end

  test "HitCounter returns empty/nil gracefully when Redis has no data" do
    # This test works with NullPool too — all methods gracefully return defaults
    assert_equal({}, IpBlock::HitCounter.counts_for([], hours: 1))
    assert_equal [], IpBlock::HitCounter.top_ips(999_999, hours: 1)
    assert_nil IpBlock::HitCounter.sample_metadata(999_999, hours: 1)
  end

  private

  def redis_available?
    REDIS_POOL.with { |r| r.respond_to?(:ping) && r.ping == "PONG" }
  rescue
    false
  end
end
