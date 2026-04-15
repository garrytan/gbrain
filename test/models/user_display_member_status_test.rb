require "test_helper"

# Tests for User#display_member_status, the single source of truth for the
# "what kind of account is this?" pill rendered next to names in event admin
# views. Four states: :member, :applicant, :non_member, :unknown.
class UserDisplayMemberStatusTest < ActiveSupport::TestCase
  test "returns :member for an active membership" do
    user = users(:verified_user)
    ensure_membership_status(user, "active")
    assert_equal :member, user.display_member_status
  end

  test "returns :member for an approved membership" do
    user = users(:verified_user)
    ensure_membership_status(user, "approved")
    assert_equal :member, user.display_member_status
  end

  test "returns :applicant for an in-flight application" do
    user = users(:regular_user)
    ensure_membership_status(user, "applied")
    assert_equal :applicant, user.display_member_status
  end

  test "returns :non_member when user has no membership at all" do
    user = users(:regular_user)
    user.membership&.delete
    user.reload
    assert_equal :non_member, user.display_member_status
  end

  test "returns :non_member when membership was rejected" do
    user = users(:regular_user)
    ensure_membership_status(user, "rejected")
    assert_equal :non_member, user.display_member_status
  end

  test "returns :unknown for a shadow user that never logged in" do
    shadow = User.create!(
      email_address: "shadow.#{SecureRandom.hex(4)}@example.com",
      password: SecureRandom.hex(16),
      discovered_via: "actblue_webhook",
      discovered_at: Time.current,
      sign_in_count: 0
    )
    assert_equal :unknown, shadow.display_member_status
  end

  test "a shadow user who has since signed in is NOT unknown" do
    shadow = User.create!(
      email_address: "reclaimed.#{SecureRandom.hex(4)}@example.com",
      password: SecureRandom.hex(16),
      discovered_via: "actblue_webhook",
      discovered_at: Time.current,
      sign_in_count: 3
    )
    # No membership → non_member (they claimed the account but haven't applied)
    assert_equal :non_member, shadow.display_member_status
  end

  private

  def ensure_membership_status(user, status)
    if user.membership
      user.membership.update_column(:status, status)
    else
      ActiveRecord::Base.connection.execute(<<~SQL)
        INSERT INTO memberships (user_id, status, created_at, updated_at)
        VALUES (#{user.id}, '#{status}', NOW(), NOW())
      SQL
    end
    user.reload
  end
end
