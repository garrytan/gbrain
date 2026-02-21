require "test_helper"

class UserMemoryTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @memory = user_memories(:lurie_opinion)
  end

  test "belongs to user" do
    assert_respond_to @memory, :user
  end

  test "belongs to channel optionally" do
    assert_respond_to @memory, :channel

    # Memory with channel
    housing_memory = user_memories(:housing_preference)
    assert_equal channels(:housing), housing_memory.channel

    # Memory without channel
    assert_nil @memory.channel
  end

  test "for_channel scope returns memories linked to channel" do
    housing_channel = channels(:housing)
    housing_memories = UserMemory.for_channel(housing_channel)

    assert housing_memories.include?(user_memories(:housing_preference))
    assert_not housing_memories.include?(user_memories(:lurie_opinion))
  end

  test "with_channels scope returns only memories with channel links" do
    memories_with_channels = @user.memories.with_channels

    assert memories_with_channels.include?(user_memories(:housing_preference))
    assert memories_with_channels.include?(user_memories(:crime_interest))
    assert_not memories_with_channels.include?(user_memories(:lurie_opinion))
  end

  test "validates memory_type presence" do
    memory = UserMemory.new(user: @user, content: "test")
    assert_not memory.valid?
    assert_includes memory.errors[:memory_type], "can't be blank"
  end

  test "validates memory_type inclusion" do
    memory = UserMemory.new(user: @user, content: "test", memory_type: "invalid")
    assert_not memory.valid?
    assert_includes memory.errors[:memory_type], "is not included in the list"
  end

  test "validates category inclusion for all categories" do
    UserMemory::CATEGORIES.each do |category|
      memory = UserMemory.new(user: @user, memory_type: "fact", content: "test", category: category)
      assert memory.valid?, "Category '#{category}' should be valid"
    end

    # Test invalid category
    memory = UserMemory.new(user: @user, memory_type: "fact", content: "test", category: "invalid_category")
    assert_not memory.valid?
  end

  test "new categories expertise, commitment, relationship are valid" do
    %w[expertise commitment relationship].each do |category|
      memory = UserMemory.new(user: @user, memory_type: "fact", content: "test", category: category)
      assert memory.valid?, "Category '#{category}' should be valid"
    end
  end

  test "validates content presence" do
    memory = UserMemory.new(user: @user, memory_type: "fact")
    assert_not memory.valid?
    assert_includes memory.errors[:content], "can't be blank"
  end

  test "validates confidence range" do
    memory = UserMemory.new(user: @user, memory_type: "fact", content: "test", confidence: 150)
    assert_not memory.valid?
  end

  test "active scope excludes superseded" do
    active_memories = @user.memories.active
    assert_not active_memories.include?(user_memories(:old_memory))
  end

  test "reinforce increases confidence" do
    original_confidence = @memory.confidence
    original_count = @memory.reinforcement_count

    @memory.reinforce!

    assert @memory.confidence > original_confidence
    assert_equal original_count + 1, @memory.reinforcement_count
  end

  test "supersede_with creates new memory and marks old as superseded" do
    original = @user.memories.create!(
      memory_type: "fact",
      content: "Old information"
    )

    new_memory = original.supersede_with!("New information")

    assert original.reload.superseded
    assert_equal new_memory.id, original.superseded_by_id
    assert_not new_memory.superseded
  end

  test "to_context_string includes confidence label" do
    @memory.confidence = 80
    assert_includes @memory.to_context_string, "confident"

    @memory.confidence = 50
    assert_includes @memory.to_context_string, "likely"

    @memory.confidence = 30
    assert_includes @memory.to_context_string, "uncertain"
  end

  # Commitment → FollowUp callback tests
  test "commitment memory creates follow-up with correct attributes" do
    assert_difference "FollowUp.count", 1 do
      @user.memories.create!(
        memory_type: "fact",
        category: "commitment",
        content: "Will contact supervisor about potholes",
        confidence: 80
      )
    end

    follow_up = FollowUp.last
    assert_equal @user, follow_up.user
    assert_equal "commitment", follow_up.topic_category
    assert_equal 2, follow_up.priority
    assert_includes follow_up.prompt, "Will contact supervisor about potholes"
    assert_in_delta 14.days.from_now, follow_up.expires_at, 5.seconds
  end

  test "non-commitment memory does not create follow-up" do
    assert_no_difference "FollowUp.count" do
      @user.memories.create!(
        memory_type: "fact",
        category: "personal",
        content: "Lives in the Mission",
        confidence: 80
      )
    end
  end

  test "sets initial reinforcement timestamp" do
    memory = @user.memories.create!(
      memory_type: "fact",
      content: "New memory"
    )
    assert_not_nil memory.last_reinforced_at
  end
end
