require "test_helper"

class Admin::ActionGroupSuggestionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    @pending_suggestion = action_group_suggestions(:transit_suggestion)
    @rejected_suggestion = action_group_suggestions(:rejected_suggestion)
  end

  test "non-admin cannot access suggestions index" do
    sign_in_as @non_admin
    get admin_action_group_suggestions_path
    assert_redirected_to root_path
  end

  test "admin can view suggestions index" do
    sign_in_as @admin
    get admin_action_group_suggestions_path
    assert_response :success
    assert_match CGI.escapeHTML(@pending_suggestion.name), response.body
  end

  test "admin can approve a suggestion and group is created" do
    sign_in_as @admin
    assert_difference "ActionGroup.count", 1 do
      post approve_admin_action_group_suggestion_path(@pending_suggestion)
    end
    assert_equal "approved", @pending_suggestion.reload.status
    new_group = ActionGroup.find_by(name: @pending_suggestion.name)
    assert new_group.present?
    assert new_group.is_active
    assert new_group.position > 0
  end

  test "approve with duplicate name shows error" do
    ActionGroup.create!(name: @pending_suggestion.name, is_active: true)
    sign_in_as @admin
    assert_no_difference "ActionGroup.count" do
      post approve_admin_action_group_suggestion_path(@pending_suggestion)
    end
    assert_equal "pending", @pending_suggestion.reload.status
    assert_match "has already been taken", flash[:alert]
  end

  test "admin can reject a suggestion" do
    sign_in_as @admin
    post reject_admin_action_group_suggestion_path(@pending_suggestion)
    assert_equal "rejected", @pending_suggestion.reload.status
    assert_redirected_to admin_action_group_suggestions_path
  end
end
