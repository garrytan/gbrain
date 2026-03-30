require "test_helper"

class ActionGroupTopicsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @member = users(:verified_user) # member of fraud_in_california
    @admin = users(:admin_user)
    @non_member = users(:regular_user) # not a GL member at all
    @other_member = users(:negative_tier_user) # GL member but NOT in fraud_in_california
    @fraud_group = action_groups(:fraud_in_california)
    @calpers_topic = action_group_topics(:calpers_topic)
    @pge_topic = action_group_topics(:pge_topic)
  end

  # ── Create ──

  test "group member can create a topic" do
    sign_in_as @member
    assert_difference "ActionGroupTopic.count", 1 do
      post action_group_topics_path, params: { action_group_id: @fraud_group.id, title: "New investigation", description: "Details" }
    end
    assert_redirected_to action_group_path(@fraud_group)
  end

  test "admin can create a topic" do
    sign_in_as @admin
    assert_difference "ActionGroupTopic.count", 1 do
      post action_group_topics_path, params: { action_group_id: @fraud_group.id, title: "Admin topic", description: "Details" }
    end
  end

  test "non-group-member cannot create a topic" do
    sign_in_as @non_member
    assert_no_difference "ActionGroupTopic.count" do
      post action_group_topics_path, params: { action_group_id: @fraud_group.id, title: "Blocked" }
    end
  end

  test "member not in group cannot create a topic" do
    sign_in_as @other_member
    assert_no_difference "ActionGroupTopic.count" do
      post action_group_topics_path, params: { action_group_id: @fraud_group.id, title: "Blocked" }
    end
    assert_redirected_to action_groups_path
  end

  test "create with blank title fails" do
    sign_in_as @member
    assert_no_difference "ActionGroupTopic.count" do
      post action_group_topics_path, params: { action_group_id: @fraud_group.id, title: "", description: "Details" }
    end
    assert_redirected_to action_group_path(@fraud_group)
  end

  test "create with blank description fails" do
    sign_in_as @member
    assert_no_difference "ActionGroupTopic.count" do
      post action_group_topics_path, params: { action_group_id: @fraud_group.id, title: "New topic", description: "" }
    end
    assert_redirected_to action_group_path(@fraud_group)
  end

  # ── Vote ──

  test "group member can vote on a topic" do
    sign_in_as @member
    assert_difference "ActionGroupTopicVote.count", 1 do
      post vote_action_group_topic_path(@pge_topic), as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal true, data["voted"]
    assert_equal 1, data["upvotes_count"]
  end

  test "duplicate vote is idempotent" do
    sign_in_as @member
    assert_no_difference "ActionGroupTopicVote.count" do
      post vote_action_group_topic_path(@calpers_topic), as: :json
    end
    assert_response :success
  end

  test "non-member cannot vote" do
    sign_in_as @non_member
    assert_no_difference "ActionGroupTopicVote.count" do
      post vote_action_group_topic_path(@calpers_topic), as: :json
    end
    assert_response :redirect
  end

  test "member not in group cannot vote" do
    sign_in_as @other_member
    assert_no_difference "ActionGroupTopicVote.count" do
      post vote_action_group_topic_path(@calpers_topic), as: :json
    end
    assert_response :forbidden
  end

  # ── IDOR prevention (security) ──

  test "member of one group cannot vote on another group's topic" do
    # @other_member is a GL member but not in fraud_in_california
    # This is the IDOR scenario: cross-group voting via direct endpoint hit
    sign_in_as @other_member
    assert_no_difference "ActionGroupTopicVote.count" do
      post vote_action_group_topic_path(@calpers_topic), as: :json
    end
    assert_response :forbidden
  end

  test "member of one group cannot unvote on another group's topic" do
    sign_in_as @other_member
    delete unvote_action_group_topic_path(@calpers_topic), as: :json
    assert_response :forbidden
  end

  # ── Unvote ──

  test "group member can unvote" do
    sign_in_as @member
    assert_difference "ActionGroupTopicVote.count", -1 do
      delete unvote_action_group_topic_path(@calpers_topic), as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal false, data["voted"]
  end

  test "unvote when not voted is a no-op" do
    sign_in_as @member
    assert_no_difference "ActionGroupTopicVote.count" do
      delete unvote_action_group_topic_path(@pge_topic), as: :json
    end
    assert_response :success
  end
end
