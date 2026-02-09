require "test_helper"

class BlockedAccountTest < ActiveSupport::TestCase
  test "requires x_user_id" do
    ba = BlockedAccount.new(x_user_id: nil)
    assert_not ba.valid?
    assert_includes ba.errors[:x_user_id], "can't be blank"
  end

  test "x_user_id must be unique" do
    existing = blocked_accounts(:hydrated_account)
    ba = BlockedAccount.new(x_user_id: existing.x_user_id)
    assert_not ba.valid?
    assert_includes ba.errors[:x_user_id], "has already been taken"
  end

  test "validates hydration_status" do
    ba = BlockedAccount.new(x_user_id: "new_id", hydration_status: "invalid")
    assert_not ba.valid?
    assert_includes ba.errors[:hydration_status], "is not included in the list"
  end

  test "default values" do
    ba = BlockedAccount.new(x_user_id: "new_id")
    assert_equal "pending", ba.hydration_status
    assert ba.blocked_by_garrytan
  end

  test "scopes" do
    assert_includes BlockedAccount.pending, blocked_accounts(:pending_account)
    assert_includes BlockedAccount.hydrated, blocked_accounts(:hydrated_account)
    assert_includes BlockedAccount.suspended, blocked_accounts(:suspended_account)
    assert_includes BlockedAccount.not_found, blocked_accounts(:not_found_account)
  end

  test "normalized_display_name" do
    ba = blocked_accounts(:hydrated_account)
    assert_equal "bad actor", ba.normalized_display_name

    ba_nil = blocked_accounts(:pending_account)
    assert_nil ba_nil.normalized_display_name
  end

  test "hydrated?" do
    assert blocked_accounts(:hydrated_account).hydrated?
    assert_not blocked_accounts(:pending_account).hydrated?
  end
end
