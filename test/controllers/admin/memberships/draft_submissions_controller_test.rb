require "test_helper"

class Admin::MembershipsController::SubmitDraftTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    @user = users(:regular_user)
    @membership = @user.create_membership!(
      status: "draft",
      location: "San Francisco, CA",
      civic_issues: "Housing",
      civic_engagement: "Voted",
      why_join: "I want to help",
      grew_up: "Short draft",
      civic_anger_story: "Short draft",
      most_broken: "Short draft",
      influential_leader: "Short draft"
    )
  end

  test "moves draft membership to applied" do
    post submit_draft_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    @membership.reload
    assert_equal "applied", @membership.status
    assert_equal "admin_accepted", @membership.activation_source
    assert_not_nil @membership.applied_at
  end

  test "creates audit event" do
    assert_difference "AdminAuditEvent.count", 1 do
      post submit_draft_admin_membership_path(@membership)
    end

    event = AdminAuditEvent.last
    assert_equal "submit_draft", event.action
    assert_equal "Membership", event.target_type
    assert_equal @membership.id, event.target_id
  end

  test "rejects non-draft membership" do
    @membership.update_columns(status: "applied", applied_at: Time.current)

    post submit_draft_admin_membership_path(@membership)

    assert_redirected_to admin_membership_path(@membership)
    assert_match(/not draft/, flash[:alert])
  end

  test "works with incomplete essays (skips essay validation)" do
    # Essays are short — under the 80-char minimum
    assert @membership.grew_up.length < 80

    post submit_draft_admin_membership_path(@membership)

    @membership.reload
    assert_equal "applied", @membership.status
  end

  test "does not trigger auto outreach for admin-submitted drafts" do
    @membership.update_columns(membership_version: Membership::VERSION_CONVERSATIONAL)

    # auto_generate_first_outreach should NOT be called since activation_source is admin_accepted
    post submit_draft_admin_membership_path(@membership)

    @membership.reload
    assert_equal "applied", @membership.status
    assert_equal "admin_accepted", @membership.activation_source
    # No outreach conversation should have been started
    assert_nil @membership.outreach_conversation_id
  end

  test "non-admin user cannot submit draft" do
    sign_in_as(@user)

    post submit_draft_admin_membership_path(@membership)

    assert_redirected_to root_path
    @membership.reload
    assert_equal "draft", @membership.status
  end
end
