require "test_helper"

class ActionGroupsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @member = users(:verified_user)
    @admin = users(:admin_user)
    @non_member = users(:regular_user)
    @fraud_group = action_groups(:fraud_in_california)
    @housing_group = action_groups(:housing_reform)
    @inactive_group = action_groups(:inactive_group)
  end

  # ── Feature flag ──

  test "redirects to root when feature flag is disabled" do
    FeatureFlag.find_by(key: "show_action_groups").update!(enabled: false)
    get action_groups_path
    assert_redirected_to root_path
    assert_equal "This feature is not yet available.", flash[:notice]
  end

  test "redirects member to root when feature flag is disabled" do
    FeatureFlag.find_by(key: "show_action_groups").update!(enabled: false)
    sign_in_as @member
    post join_action_group_path(@housing_group), as: :json
    assert_redirected_to root_path
  end

  # ── Access control ──

  test "unauthenticated user can view action groups" do
    get action_groups_path
    assert_response :success
  end

  test "non-member can view action groups" do
    sign_in_as @non_member
    get action_groups_path
    assert_response :success
  end

  test "member can access action groups page" do
    sign_in_as @member
    get action_groups_path
    assert_response :success
  end

  test "admin can access action groups page" do
    sign_in_as @admin
    get action_groups_path
    assert_response :success
  end

  # ── Index ──

  test "index shows active groups" do
    sign_in_as @member
    get action_groups_path
    assert_response :success
    assert_match @fraud_group.name, response.body
    assert_match @housing_group.name, response.body
  end

  test "index does not show inactive groups" do
    sign_in_as @member
    get action_groups_path
    assert_no_match(/Archived Group/, response.body)
  end

  test "index shows Joined badge for groups user has joined" do
    sign_in_as @member
    get action_groups_path
    # verified_user has joined fraud_in_california via fixture
    assert_match /Joined/, response.body
  end

  test "unauthenticated user sees apply links instead of join buttons" do
    get action_groups_path
    assert_match /\/apply\?action_group=#{@fraud_group.id}/, response.body
  end

  test "non-member sees apply links instead of join buttons" do
    sign_in_as @non_member
    get action_groups_path
    assert_match /\/apply\?action_group=#{@fraud_group.id}/, response.body
  end

  # ── Join ──

  test "member can join a group" do
    sign_in_as @member
    assert_difference "ActionGroupMembership.count", 1 do
      post join_action_group_path(@housing_group), as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert data["join_info"].present?
  end

  test "join returns custom join_info when set" do
    sign_in_as @member
    post join_action_group_path(@fraud_group), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal @fraud_group.join_info, data["join_info"]
  end

  test "join returns default message when join_info is nil" do
    sign_in_as @member
    post join_action_group_path(@housing_group), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal ActionGroupsController::DEFAULT_JOIN_INFO, data["join_info"]
  end

  test "duplicate join is idempotent" do
    sign_in_as @member
    # verified_user already joined fraud_in_california via fixture
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@fraud_group), as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal @fraud_group.join_info, data["join_info"]
  end

  test "non-member cannot join a group" do
    sign_in_as @non_member
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@housing_group), as: :json
    end
    assert_redirected_to membership_path
  end

  test "unauthenticated user cannot join a group" do
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@housing_group), as: :json
    end
    assert_response :redirect
  end
end
