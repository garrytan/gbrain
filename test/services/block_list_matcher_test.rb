require "test_helper"

class BlockListMatcherTest < ActiveSupport::TestCase
  test "returns empty for nil user" do
    assert_equal [], BlockListMatcher.check_user(nil)
  end

  test "returns empty when no matches" do
    user = users(:regular_user)
    user.x_handle = "nobody_matches_this"
    matches = BlockListMatcher.check_user(user)
    assert_empty matches
  end

  test "x_handle match returns high confidence" do
    user = users(:regular_user)
    user.x_handle = "badactor"

    matches = BlockListMatcher.check_user(user)
    assert_equal 1, matches.length
    assert_equal "high", matches.first.confidence
    assert_equal "x_handle", matches.first.match_type
    assert_equal blocked_accounts(:hydrated_account), matches.first.blocked_account
  end

  test "x_handle match is case insensitive" do
    user = users(:regular_user)
    user.x_handle = "BadActor"

    matches = BlockListMatcher.check_user(user)
    assert_equal 1, matches.length
    assert_equal "high", matches.first.confidence
  end

  test "x_handle match strips @ prefix" do
    user = users(:regular_user)
    user.x_handle = "@badactor"

    matches = BlockListMatcher.check_user(user)
    assert_equal 1, matches.length
    assert_equal "high", matches.first.confidence
  end

  test "name match returns medium confidence" do
    user = users(:regular_user)
    user.name = "John Doe"
    user.x_handle = nil

    matches = BlockListMatcher.check_user(user)
    assert_equal 1, matches.length
    assert_equal "medium", matches.first.confidence
    assert_equal "name", matches.first.match_type
    assert_equal blocked_accounts(:name_match_account), matches.first.blocked_account
  end

  test "name match is case insensitive" do
    user = users(:regular_user)
    user.name = "john doe"
    user.x_handle = nil

    matches = BlockListMatcher.check_user(user)
    assert_equal 1, matches.length
    assert_equal "medium", matches.first.confidence
  end

  test "deduplicates when both handle and name match" do
    # Set up user with handle matching one account and name matching the same account
    ba = blocked_accounts(:hydrated_account)
    user = users(:regular_user)
    user.x_handle = ba.username
    user.name = ba.display_name

    matches = BlockListMatcher.check_user(user)
    # Should only appear once (handle match takes priority)
    assert_equal 1, matches.length
    assert_equal "high", matches.first.confidence
    assert_equal "x_handle", matches.first.match_type
  end

  test "high confidence matches sorted before medium" do
    # Create a scenario where both match types fire for different accounts
    ba_handle = blocked_accounts(:hydrated_account)
    ba_name = blocked_accounts(:name_match_account)

    user = users(:regular_user)
    user.x_handle = ba_handle.username
    user.name = ba_name.display_name

    matches = BlockListMatcher.check_user(user)
    assert_equal 2, matches.length
    assert_equal "high", matches.first.confidence
    assert_equal "medium", matches.last.confidence
  end

  test "only matches hydrated accounts for name matching" do
    # Pending accounts shouldn't show up in name matches
    user = users(:regular_user)
    user.name = "Some Name"
    user.x_handle = nil

    # This name doesn't match any hydrated account display_name
    matches = BlockListMatcher.check_user(user)
    assert_empty matches
  end
end
