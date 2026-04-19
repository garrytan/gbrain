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
    sign_in_as @member
    get action_groups_path
    assert_redirected_to root_path
    assert_equal "This feature is not yet available.", flash[:notice]
  end

  test "redirects member to root when feature flag is disabled for join" do
    FeatureFlag.find_by(key: "show_action_groups").update!(enabled: false)
    sign_in_as @member
    post join_action_group_path(@housing_group), as: :json
    assert_redirected_to root_path
  end

  # ── Access control (members-only) ──

  test "unauthenticated user is redirected from index" do
    get action_groups_path
    assert_response :redirect
  end

  test "non-member is redirected from index" do
    sign_in_as @non_member
    get action_groups_path
    assert_redirected_to membership_path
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

  # ── Navbar link visibility ──

  test "navbar shows action groups link to members when flag is on" do
    FeatureFlag.find_by(key: "show_action_groups").update!(enabled: true)
    sign_in_as @member
    get stories_path
    assert_match "Action Groups", response.body
  end

  test "navbar hides action groups link from non-members when flag is on" do
    FeatureFlag.find_by(key: "show_action_groups").update!(enabled: true)
    sign_in_as @non_member
    get stories_path
    assert_no_match(/Action Groups/, response.body)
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
    assert_match /Joined/, response.body
  end

  test "index links group names to show page" do
    sign_in_as @member
    get action_groups_path
    assert_match action_group_path(@fraud_group), response.body
  end

  # ── Show ──

  test "member can view group show page" do
    sign_in_as @member
    get action_group_path(@fraud_group)
    assert_response :success
    assert_match @fraud_group.name, response.body
  end

  test "show page displays action group's join_info when present (members only)" do
    sign_in_as @member
    get action_group_path(@fraud_group)
    assert_match @fraud_group.join_info, response.body
    assert_no_match(/#{Regexp.escape(ActionGroupsController::DEFAULT_JOIN_INFO)}/, response.body)
  end

  test "show page falls back to DEFAULT_JOIN_INFO when join_info is blank" do
    sign_in_as @member
    @housing_group.update!(join_info: nil)
    # join the housing group so the members-only banner renders
    @member.action_group_memberships.create!(action_group: @housing_group)
    get action_group_path(@housing_group)
    assert_match "Once we hit critical mass", response.body
  end

  test "show page auto-links URLs in join_info" do
    sign_in_as @member
    url = "https://signal.group/#ABC123"
    @fraud_group.update!(join_info: "Join here -> #{url}")
    get action_group_path(@fraud_group)
    assert_match %(href="#{url}"), response.body
    assert_match "target=\"_blank\"", response.body
  end

  test "show page hides join_info banner from non-members" do
    sign_in_as @member
    # @member is not a member of housing_group
    get action_group_path(@housing_group)
    assert_no_match(/Next meeting/, response.body)
  end

  test "show page displays topics" do
    sign_in_as @member
    get action_group_path(@fraud_group)
    assert_match action_group_topics(:calpers_topic).title, response.body
  end

  test "unauthenticated user is redirected from show" do
    get action_group_path(@fraud_group)
    assert_response :redirect
  end

  # ── Join ──

  test "member can join with phone and reason" do
    sign_in_as @member
    assert_difference "ActionGroupMembership.count", 1 do
      post join_action_group_path(@housing_group), params: { phone: "5551234567", reason: "I care about housing" }, as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert data["success"]

    # Phone saved to user
    assert_equal "5551234567", @member.reload.phone_number
    # Reason saved to membership
    membership = @member.action_group_memberships.find_by(action_group: @housing_group)
    assert_equal "I care about housing", membership.reason
    assert_equal "approved", membership.status
  end

  test "join sends email to Jamie" do
    sign_in_as @member
    assert_enqueued_emails 1 do
      post join_action_group_path(@housing_group), params: { phone: "5551234567" }, as: :json
    end
  end

  test "join returns success" do
    sign_in_as @member
    post join_action_group_path(@housing_group), params: { phone: "5551234567" }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data["success"]
  end

  test "duplicate join is idempotent" do
    sign_in_as @member
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@fraud_group), params: { phone: "5551234567" }, as: :json
    end
    assert_response :success
  end

  test "non-member cannot join a group" do
    sign_in_as @non_member
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@housing_group), params: { phone: "5551234567" }, as: :json
    end
    assert_redirected_to membership_path
  end

  test "unauthenticated user cannot join a group" do
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@housing_group), params: { phone: "5551234567" }, as: :json
    end
    assert_response :redirect
  end

  test "phone is not overwritten if user already has one" do
    @member.update!(phone_number: "1112223333")
    sign_in_as @member
    post join_action_group_path(@housing_group), params: { phone: "9998887777" }, as: :json
    assert_equal "1112223333", @member.reload.phone_number
  end

  test "join without phone number is rejected" do
    sign_in_as @member
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@housing_group), params: { phone: "" }, as: :json
    end
    assert_response :unprocessable_entity
    data = JSON.parse(response.body)
    assert_equal "Phone number is required", data["error"]
  end

  test "join without phone param is rejected" do
    sign_in_as @member
    assert_no_difference "ActionGroupMembership.count" do
      post join_action_group_path(@housing_group), params: { reason: "interested" }, as: :json
    end
    assert_response :unprocessable_entity
  end

  test "join skips phone validation if user already has one" do
    @member.update!(phone_number: "1112223333")
    sign_in_as @member
    assert_difference "ActionGroupMembership.count", 1 do
      post join_action_group_path(@housing_group), params: { phone: "" }, as: :json
    end
    assert_response :success
  end

  # ── Leave ──

  test "member can leave a group they joined" do
    sign_in_as @member
    assert_difference "ActionGroupMembership.count", -1 do
      delete leave_action_group_path(@fraud_group), as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert data["success"]
  end

  test "leave is idempotent when not a member" do
    sign_in_as @member
    assert_no_difference "ActionGroupMembership.count" do
      delete leave_action_group_path(@housing_group), as: :json
    end
    assert_response :success
  end

  test "non-member cannot hit leave endpoint" do
    sign_in_as @non_member
    delete leave_action_group_path(@fraud_group), as: :json
    assert_redirected_to membership_path
  end

  test "unauthenticated user cannot leave a group" do
    delete leave_action_group_path(@fraud_group), as: :json
    assert_response :redirect
  end

  test "show page displays leave button for members" do
    sign_in_as @member
    get action_group_path(@fraud_group)
    assert_match "Leave", response.body
  end

  test "show page does not display leave button for non-members" do
    sign_in_as @member
    get action_group_path(@housing_group)
    assert_no_match(/data-action-group-leave/, response.body)
  end
end
