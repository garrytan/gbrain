require "test_helper"

class ChatTools::SaveMemoryToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::SaveMemoryTool.new(user: @user)
  end

  # THE BUG WE CAUGHT: Anthropic API sends symbol keys, code expected string keys
  test "handles symbol keys from Anthropic API" do
    input = {
      memory_type: :fact,
      category: :personal,
      content: "Works as an engineer at Acme Corp",
      confidence: 80
    }

    result = @tool.call(input)

    assert_includes result, "Saved new fact"
    assert @user.memories.exists?(content: "Works as an engineer at Acme Corp")
  end

  test "handles string keys" do
    input = {
      "memory_type" => "fact",
      "category" => "personal",
      "content" => "Lives in Pacific Heights neighborhood",
      "confidence" => 75
    }

    result = @tool.call(input)

    assert_includes result, "Saved new fact"
    assert @user.memories.exists?(content: "Lives in Pacific Heights neighborhood")
  end

  test "handles mixed symbol and string keys" do
    input = {
      memory_type: "preference",
      "content" => "Prefers bullet point summaries",
      category: :behavior
    }

    result = @tool.call(input)

    assert_includes result, "Saved new preference"
  end

  test "creates memory with all fields" do
    input = {
      memory_type: :insight,
      category: :issue,
      content: "User deeply cares about housing",
      source_context: "Mentioned multiple times",
      confidence: 90
    }

    @tool.call(input)

    memory = @user.memories.last
    assert_equal "insight", memory.memory_type
    assert_equal "issue", memory.category
    assert_equal "User deeply cares about housing", memory.content
    assert_equal "Mentioned multiple times", memory.source_context
    assert_equal 90, memory.confidence
  end

  test "uses default confidence when not provided" do
    input = {
      memory_type: :fact,
      content: "Lives in Noe Valley"
    }

    @tool.call(input)

    memory = @user.memories.last
    assert_equal 50, memory.confidence
  end

  test "reinforces similar existing memory" do
    existing = @user.memories.create!(
      memory_type: "fact",
      category: "personal",
      content: "Commutes from Oakland to San Francisco daily"
    )
    original_confidence = existing.confidence

    input = {
      memory_type: :fact,
      category: :personal,
      content: "Commutes from Oakland to San Francisco every day"
    }

    result = @tool.call(input)

    # Should reinforce, not create new
    assert_includes result.downcase, "reinforce"
    existing.reload
    assert existing.confidence >= original_confidence
  end

  test "returns error message on validation failure" do
    input = {
      memory_type: "invalid_type",
      content: "test"
    }

    result = @tool.call(input)

    assert_includes result, "Error"
  end
end
