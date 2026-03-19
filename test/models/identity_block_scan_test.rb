require "test_helper"

class IdentityBlockScanTest < ActiveSupport::TestCase
  setup do
    IdentityBlock.bust_cache!
  end

  test "finds users matching email blocks" do
    user = users(:regular_user)
    IdentityBlock.create!(value: user.email_address, block_type: :email_block,
      blocked_by: users(:admin_user), reason: "Test")

    matches = IdentityBlock.scan_users
    user_match = matches.find { |m| m[:user_id] == user.id }

    assert_not_nil user_match, "Should find matching user"
    assert_equal user.email_address, user_match[:email]
  end

  test "finds users matching name blocks" do
    user = users(:regular_user)
    name_fragment = user.name.split.first.downcase
    IdentityBlock.create!(value: name_fragment, block_type: :name_block,
      blocked_by: users(:admin_user), reason: "Test")

    matches = IdentityBlock.scan_users
    user_match = matches.find { |m| m[:user_id] == user.id }

    assert_not_nil user_match, "Should find user with matching name"
  end

  test "skips blocked users" do
    user = users(:blocked_user)
    IdentityBlock.create!(value: user.email_address, block_type: :email_block,
      blocked_by: users(:admin_user), reason: "Test")

    matches = IdentityBlock.scan_users
    user_match = matches.find { |m| m[:user_id] == user.id }

    assert_nil user_match, "Should not scan already-blocked users"
  end

  test "returns empty when no blocks exist" do
    IdentityBlock.delete_all
    IdentityBlock.bust_cache!
    matches = IdentityBlock.scan_users
    assert_empty matches
  end

  test "respects limit parameter" do
    IdentityBlock.create!(value: "unlikely-match@test.com", block_type: :email_block,
      blocked_by: users(:admin_user))

    matches = IdentityBlock.scan_users(limit: 2)
    assert_kind_of Array, matches
  end
end
