require "test_helper"

class ActionGroupSuggestionsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @member = users(:verified_user)
    @non_member = users(:regular_user)
  end

  test "member can suggest a group" do
    sign_in_as @member
    assert_difference "ActionGroupSuggestion.count", 1 do
      post action_group_suggestions_path, params: { name: "Transit Group", description: "BART accountability" }, as: :json
    end
    assert_response :success
  end

  test "suggestion sends email to Jamie" do
    sign_in_as @member
    assert_enqueued_emails 1 do
      post action_group_suggestions_path, params: { name: "Transit Group" }, as: :json
    end
  end

  test "suggestion with blank name fails" do
    sign_in_as @member
    assert_no_difference "ActionGroupSuggestion.count" do
      post action_group_suggestions_path, params: { name: "" }, as: :json
    end
    assert_response :unprocessable_entity
  end

  test "non-member cannot suggest" do
    sign_in_as @non_member
    assert_no_difference "ActionGroupSuggestion.count" do
      post action_group_suggestions_path, params: { name: "Blocked" }, as: :json
    end
    assert_redirected_to membership_path
  end

  test "unauthenticated user cannot suggest" do
    assert_no_difference "ActionGroupSuggestion.count" do
      post action_group_suggestions_path, params: { name: "Blocked" }, as: :json
    end
    assert_response :redirect
  end
end
