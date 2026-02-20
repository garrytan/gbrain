require "test_helper"

class ActionGroupTest < ActiveSupport::TestCase
  test "valid action group" do
    group = ActionGroup.new(name: "Test Group", description: "A test group")
    assert group.valid?
  end

  test "requires name" do
    group = ActionGroup.new(name: nil)
    assert_not group.valid?
    assert_includes group.errors[:name], "can't be blank"
  end

  test "requires unique name" do
    existing = action_groups(:fraud_in_california)
    group = ActionGroup.new(name: existing.name)
    assert_not group.valid?
    assert_includes group.errors[:name], "has already been taken"
  end

  test "active scope returns only active groups" do
    active = ActionGroup.active
    assert active.include?(action_groups(:fraud_in_california))
    assert active.include?(action_groups(:housing_reform))
    assert_not active.include?(action_groups(:inactive_group))
  end

  test "ordered scope sorts by position then name" do
    ordered = ActionGroup.active.ordered
    assert_equal action_groups(:fraud_in_california), ordered.first
    assert_equal action_groups(:housing_reform), ordered.second
  end

  test "has many memberships" do
    group = action_groups(:fraud_in_california)
    assert_equal 1, group.action_group_memberships.count
  end

  test "has many users through memberships" do
    group = action_groups(:fraud_in_california)
    assert_includes group.users, users(:verified_user)
  end

  test "destroying group destroys memberships" do
    group = action_groups(:fraud_in_california)
    assert_difference "ActionGroupMembership.count", -1 do
      group.destroy
    end
  end

  test "defaults is_active to true" do
    group = ActionGroup.create!(name: "New Group")
    assert group.is_active
  end

  test "defaults position to 0" do
    group = ActionGroup.create!(name: "New Group")
    assert_equal 0, group.position
  end
end
