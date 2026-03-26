require "test_helper"

class Admin::ActionGroupTopicsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @non_admin = users(:verified_user)
    @fraud_group = action_groups(:fraud_in_california)
    @topic = action_group_topics(:calpers_topic)
  end

  test "non-admin cannot delete a topic" do
    sign_in_as @non_admin
    assert_no_difference "ActionGroupTopic.count" do
      delete admin_action_group_topic_path(@fraud_group, @topic)
    end
    assert_redirected_to root_path
  end

  test "admin can delete a topic" do
    sign_in_as @admin
    assert_difference "ActionGroupTopic.count", -1 do
      delete admin_action_group_topic_path(@fraud_group, @topic)
    end
    assert_redirected_to admin_action_group_path(@fraud_group)
  end

  test "deleting topic also deletes its votes" do
    sign_in_as @admin
    assert @topic.votes.any?
    assert_difference "ActionGroupTopicVote.count", -@topic.votes.count do
      delete admin_action_group_topic_path(@fraud_group, @topic)
    end
  end
end
