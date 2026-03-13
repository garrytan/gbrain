require "test_helper"

class MembershipOutreachChannelTest < ActionCable::Channel::TestCase
  setup do
    FeatureFlag.find_or_create_by!(key: "conversational_onboarding") { |f| f.description = "Test" }.update!(enabled: true)

    @admin = users(:one)
    @admin.update!(admin: true) unless @admin.admin?

    @user = users(:regular_user)
    @user.membership&.destroy
    @user.reload
    @user.create_membership!(
      status: "applied",
      applied_at: Time.current,
      membership_version: Membership::VERSION_CONVERSATIONAL
    )
    @membership = @user.membership
  end

  test "admin can subscribe to membership channel" do
    stub_connection(current_user: @admin)
    subscribe(membership_id: @membership.id)
    assert subscription.confirmed?
  end

  test "non-admin is rejected" do
    stub_connection(current_user: @user)
    subscribe(membership_id: @membership.id)
    assert subscription.rejected?
  end

  test "nil user is rejected" do
    stub_connection(current_user: nil)
    subscribe(membership_id: @membership.id)
    assert subscription.rejected?
  end

  test "invalid membership_id is rejected" do
    stub_connection(current_user: @admin)
    subscribe(membership_id: 999999)
    assert subscription.rejected?
  end
end
