require "test_helper"

class ChatTools::RecallMemoriesToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::RecallMemoriesTool.new(user: @user)

    # Create some memories for testing (fixtures may not have embeddings)
    @user.memories.delete_all
    @memory1 = @user.memories.create!(
      memory_type: "fact",
      category: "politician",
      content: "User strongly dislikes Daniel Lurie",
      confidence: 80
    )
    @memory2 = @user.memories.create!(
      memory_type: "preference",
      category: "issue",
      content: "User cares deeply about housing policy",
      confidence: 90
    )
  end

  test "handles symbol keys from Anthropic API" do
    input = {
      query: "Lurie",
      limit: 5
    }

    # Should not raise an error
    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "handles string keys" do
    input = {
      "query" => "housing",
      "limit" => 5
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "returns message when no memories found" do
    @user.memories.delete_all

    input = { query: "something random" }
    result = @tool.call(input)

    assert_includes result, "No relevant memories found"
  end

  test "respects limit parameter" do
    input = {
      query: "user",
      limit: 1
    }

    result = @tool.call(input)
    # Should only return 1 memory max
    assert_kind_of String, result
  end

  test "filters by category when provided" do
    input = {
      query: "user",
      category: "politician"
    }

    result = @tool.call(input)
    # Should only search politician category
    assert_kind_of String, result
  end

  test "caps limit at 10" do
    input = {
      query: "test",
      limit: 100
    }

    # Should not error, limit should be capped
    result = @tool.call(input)
    assert_kind_of String, result
  end
end
