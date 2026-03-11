require "test_helper"

class BlockListMatchTest < ActiveSupport::TestCase
  test "valid match" do
    match = block_list_matches(:match_one)
    assert match.valid?
  end

  test "requires user" do
    match = BlockListMatch.new(blocked_account: blocked_accounts(:hydrated_account), confidence: "high", match_type: "x_handle", scanned_at: Time.current)
    assert_not match.valid?
    assert_includes match.errors[:user], "must exist"
  end

  test "requires blocked_account" do
    match = BlockListMatch.new(user: users(:regular_user), confidence: "high", match_type: "x_handle", scanned_at: Time.current)
    assert_not match.valid?
    assert_includes match.errors[:blocked_account], "must exist"
  end

  test "validates confidence inclusion" do
    match = block_list_matches(:match_one)
    match.confidence = "invalid"
    assert_not match.valid?
    assert_includes match.errors[:confidence], "is not included in the list"
  end

  test "validates match_type inclusion" do
    match = block_list_matches(:match_one)
    match.match_type = "invalid"
    assert_not match.valid?
    assert_includes match.errors[:match_type], "is not included in the list"
  end

  test "requires scanned_at" do
    match = block_list_matches(:match_one)
    match.scanned_at = nil
    assert_not match.valid?
    assert_includes match.errors[:scanned_at], "can't be blank"
  end

  test "unique constraint on user + blocked_account" do
    existing = block_list_matches(:match_one)
    dup = BlockListMatch.new(
      user: existing.user,
      blocked_account: existing.blocked_account,
      confidence: "medium",
      match_type: "name",
      scanned_at: Time.current
    )
    assert_not dup.valid?
    assert_includes dup.errors[:user_id], "has already been taken"
  end
end
