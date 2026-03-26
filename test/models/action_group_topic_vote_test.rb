require "test_helper"

class ActionGroupTopicVoteTest < ActiveSupport::TestCase
  test "valid with topic and user" do
    vote = ActionGroupTopicVote.new(
      action_group_topic: action_group_topics(:pge_topic),
      user: users(:verified_user)
    )
    assert vote.valid?
  end

  test "enforces one vote per user per topic" do
    # verified_user already voted on calpers_topic via fixture
    vote = ActionGroupTopicVote.new(
      action_group_topic: action_group_topics(:calpers_topic),
      user: users(:verified_user)
    )
    assert_not vote.valid?
  end

  test "same user can vote on different topics" do
    vote = ActionGroupTopicVote.new(
      action_group_topic: action_group_topics(:pge_topic),
      user: users(:verified_user)
    )
    assert vote.valid?
  end

  test "counter_cache increments on create" do
    topic = action_group_topics(:pge_topic)
    assert_equal 0, topic.upvotes_count

    ActionGroupTopicVote.create!(action_group_topic: topic, user: users(:verified_user))
    assert_equal 1, topic.reload.upvotes_count
  end

  test "counter_cache decrements on destroy" do
    topic = action_group_topics(:calpers_topic)
    initial = topic.upvotes_count

    vote = topic.votes.first
    vote.destroy
    assert_equal initial - 1, topic.reload.upvotes_count
  end
end
