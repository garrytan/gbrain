require "test_helper"

class IdentityBlockTest < ActiveSupport::TestCase
  setup do
    IdentityBlock.bust_cache!
  end

  # ─── Validations ───────────────────────────────────────────

  test "valid email block saves" do
    block = IdentityBlock.new(value: "test@example.com", block_type: :email_block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "valid name block saves" do
    block = IdentityBlock.new(value: "Some Name", block_type: :name_block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "blank value rejected" do
    block = IdentityBlock.new(value: "", block_type: :email_block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:value].any?
  end

  test "duplicate value + block_type rejected" do
    block = IdentityBlock.new(value: "blocked@badactor.com", block_type: :email_block, blocked_by: users(:admin_user))
    assert_not block.valid?
    assert block.errors[:value].any? { |e| e.include?("already has") }
  end

  test "duplicate value case-insensitive rejected" do
    block = IdentityBlock.new(value: "BLOCKED@BADACTOR.COM", block_type: :email_block, blocked_by: users(:admin_user))
    assert_not block.valid?
  end

  test "same value with different block_type is valid" do
    block = IdentityBlock.new(value: "bad actor", block_type: :email_block, blocked_by: users(:admin_user))
    assert block.valid?
  end

  test "strips whitespace from value" do
    block = IdentityBlock.new(value: "  test@example.com  ", block_type: :email_block, blocked_by: users(:admin_user))
    block.valid?
    assert_equal "test@example.com", block.value
  end

  test "normalizes email to lowercase" do
    block = IdentityBlock.new(value: "TEST@Example.COM", block_type: :email_block, blocked_by: users(:admin_user))
    block.valid?
    assert_equal "test@example.com", block.value
  end

  test "normalizes name to lowercase" do
    block = IdentityBlock.new(value: "John Smith", block_type: :name_block, blocked_by: users(:admin_user))
    block.valid?
    assert_equal "john smith", block.value
  end

  # ─── match_user ─────────────────────────────────────────────

  test "matches user by email (case-insensitive)" do
    user = User.new(email_address: "BLOCKED@BADACTOR.COM", name: "Innocent Person")
    matches = IdentityBlock.match_user(user)
    assert_equal 1, matches.size
    assert_equal "blocked@badactor.com", matches.first.value
    assert matches.first.email_block?
  end

  test "matches user by name (case-insensitive contains)" do
    user = User.new(email_address: "clean@example.com", name: "I Am A Bad Actor Jr")
    matches = IdentityBlock.match_user(user)
    assert_equal 1, matches.size
    assert_equal "bad actor", matches.first.value
    assert matches.first.name_block?
  end

  test "no match returns empty array" do
    user = User.new(email_address: "clean@example.com", name: "Clean Person")
    matches = IdentityBlock.match_user(user)
    assert_empty matches
  end

  test "nil user returns empty array" do
    assert_empty IdentityBlock.match_user(nil)
  end

  test "user with nil name does not crash" do
    user = User.new(email_address: "clean@example.com", name: nil)
    matches = IdentityBlock.match_user(user)
    assert_empty matches
  end

  test "user with nil email does not crash" do
    user = User.new(email_address: nil, name: "Clean Person")
    matches = IdentityBlock.match_user(user)
    assert_empty matches
  end

  test "matches both email and name when both match" do
    user = User.new(email_address: "blocked@badactor.com", name: "A Bad Actor")
    matches = IdentityBlock.match_user(user)
    assert_equal 2, matches.size
    types = matches.map(&:block_type).sort
    assert_equal %w[email_block name_block], types
  end

  # ─── Fail-open ───────────────────────────────────────────────

  test "match_user returns empty array on exception (fail-open)" do
    IdentityBlock.stubs(:cached_lists).raises(RuntimeError, "Redis down")
    user = User.new(email_address: "test@example.com", name: "Test Person")
    matches = IdentityBlock.match_user(user)
    assert_empty matches
  end

  # ─── Cache ──────────────────────────────────────────────────

  test "bust_cache! clears the cache" do
    # Warm the cache
    IdentityBlock.match_user(User.new(email_address: "test@test.com"))

    # Add a new block
    IdentityBlock.create!(value: "test@test.com", block_type: :email_block, blocked_by: users(:admin_user))

    # After commit callback busts cache, so match should find it
    matches = IdentityBlock.match_user(User.new(email_address: "test@test.com"))
    assert_equal 1, matches.size
  end
end
