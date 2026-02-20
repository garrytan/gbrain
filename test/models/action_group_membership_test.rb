require "test_helper"

class ActionGroupMembershipTest < ActiveSupport::TestCase
  test "valid membership" do
    membership = ActionGroupMembership.new(
      action_group: action_groups(:housing_reform),
      user: users(:verified_user)
    )
    assert membership.valid?
  end

  test "requires action_group" do
    membership = ActionGroupMembership.new(user: users(:verified_user))
    assert_not membership.valid?
  end

  test "requires user" do
    membership = ActionGroupMembership.new(action_group: action_groups(:fraud_in_california))
    assert_not membership.valid?
  end

  test "prevents duplicate membership" do
    existing = action_group_memberships(:verified_user_fraud)
    duplicate = ActionGroupMembership.new(
      action_group: existing.action_group,
      user: existing.user
    )
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:user_id], "has already been taken"
  end

  test "same user can join different groups" do
    membership = ActionGroupMembership.new(
      action_group: action_groups(:housing_reform),
      user: users(:verified_user)
    )
    assert membership.valid?
  end

  test "different users can join same group" do
    membership = ActionGroupMembership.new(
      action_group: action_groups(:fraud_in_california),
      user: users(:admin_user)
    )
    assert membership.valid?
  end
end
