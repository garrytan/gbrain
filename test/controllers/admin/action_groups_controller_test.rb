require "test_helper"

class Admin::ActionGroupsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    sign_in_as @admin
    @fraud_group = action_groups(:fraud_in_california)
  end

  # ── Access control ──

  test "non-admin is redirected" do
    sign_in_as @non_admin
    get admin_action_groups_path
    assert_redirected_to root_path
  end

  # ── Index ──

  test "index lists all groups with join counts" do
    get admin_action_groups_path
    assert_response :success
    assert_match @fraud_group.name, response.body
    assert_match "Housing Reform", response.body
    assert_match "Archived Group", response.body
  end

  # ── Show ──

  test "show renders group details and members" do
    get admin_action_group_path(@fraud_group)
    assert_response :success
    assert_match @fraud_group.name, response.body
    assert_match "1 member", response.body
    assert_match "Verified User", response.body
  end

  test "show renders empty state when no members" do
    get admin_action_group_path(action_groups(:inactive_group))
    assert_response :success
    assert_match "No members yet", response.body
  end

  # ── New / Create ──

  test "new renders form" do
    get new_admin_action_group_path
    assert_response :success
  end

  test "create with valid params" do
    assert_difference "ActionGroup.count", 1 do
      post admin_action_groups_path, params: {
        action_group: { name: "Education Reform", description: "Fix schools", position: 5 }
      }
    end
    assert_redirected_to admin_action_groups_path
    assert_equal "Action group created.", flash[:notice]
  end

  test "create with invalid params re-renders form" do
    assert_no_difference "ActionGroup.count" do
      post admin_action_groups_path, params: {
        action_group: { name: "" }
      }
    end
    assert_response :unprocessable_entity
  end

  test "create with duplicate name fails" do
    assert_no_difference "ActionGroup.count" do
      post admin_action_groups_path, params: {
        action_group: { name: @fraud_group.name }
      }
    end
    assert_response :unprocessable_entity
  end

  # ── Edit / Update ──

  test "edit renders form" do
    get edit_admin_action_group_path(@fraud_group)
    assert_response :success
  end

  test "update with valid params" do
    patch admin_action_group_path(@fraud_group), params: {
      action_group: { name: "Updated Name" }
    }
    assert_redirected_to admin_action_group_path(@fraud_group)
    assert_equal "Updated Name", @fraud_group.reload.name
  end

  test "update with invalid params re-renders form" do
    patch admin_action_group_path(@fraud_group), params: {
      action_group: { name: "" }
    }
    assert_response :unprocessable_entity
  end

  # ── Reorder ──

  test "reorder updates positions" do
    group_a = action_groups(:fraud_in_california)
    group_b = action_groups(:housing_reform)

    patch reorder_admin_action_groups_path, params: { ids: [group_b.id, group_a.id] }, as: :json
    assert_response :ok

    assert_equal 1, group_a.reload.position
    assert_equal 0, group_b.reload.position
  end

  test "reorder rejects missing ids" do
    patch reorder_admin_action_groups_path, params: {}, as: :json
    assert_response :bad_request
  end

  test "reorder rejects empty ids" do
    patch reorder_admin_action_groups_path, params: { ids: [] }, as: :json
    assert_response :bad_request
  end

  test "non-admin cannot reorder" do
    sign_in_as @non_admin
    patch reorder_admin_action_groups_path, params: { ids: [action_groups(:fraud_in_california).id] }, as: :json
    assert_redirected_to root_path
  end

  # ── Destroy ──

  test "destroy removes group and memberships" do
    assert_difference "ActionGroup.count", -1 do
      assert_difference "ActionGroupMembership.count", -1 do
        delete admin_action_group_path(@fraud_group)
      end
    end
    assert_redirected_to admin_action_groups_path
  end
end
