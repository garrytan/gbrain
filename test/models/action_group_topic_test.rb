require "test_helper"

class ActionGroupTopicTest < ActiveSupport::TestCase
  test "valid with title, description, group, and user" do
    topic = ActionGroupTopic.new(
      title: "Test topic",
      description: "Why this matters",
      action_group: action_groups(:fraud_in_california),
      user: users(:verified_user)
    )
    assert topic.valid?
  end

  test "invalid without title" do
    topic = ActionGroupTopic.new(
      description: "Some description",
      action_group: action_groups(:fraud_in_california),
      user: users(:verified_user)
    )
    assert_not topic.valid?
  end

  test "invalid without description" do
    topic = ActionGroupTopic.new(
      title: "Test topic",
      action_group: action_groups(:fraud_in_california),
      user: users(:verified_user)
    )
    assert_not topic.valid?
  end

  test "by_popularity orders by upvotes desc then created_at desc" do
    topics = action_groups(:fraud_in_california).topics.by_popularity
    assert topics.first.upvotes_count >= topics.last.upvotes_count
  end

  test "destroying topic destroys votes" do
    topic = action_group_topics(:calpers_topic)
    assert topic.votes.any?
    topic.destroy
    assert_equal 0, ActionGroupTopicVote.where(action_group_topic_id: topic.id).count
  end
end
