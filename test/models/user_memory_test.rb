require "test_helper"

class UserMemoryTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @memory = user_memories(:lurie_opinion)
  end

  test "belongs to user" do
    assert_respond_to @memory, :user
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

  test "sets initial reinforcement timestamp" do
    memory = @user.memories.create!(
      memory_type: "fact",
      content: "New memory"
    )
    assert_not_nil memory.last_reinforced_at
  end
end
