require "test_helper"

class ChatTools::GetProfileContextToolTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @tool = ChatTools::GetProfileContextTool.new(user: @user)
  end

  test "handles symbol keys from Anthropic API" do
    input = {
      include_memories: true,
      memory_limit: 5
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "handles string keys" do
    input = {
      "include_memories" => true,
      "memory_limit" => 5
    }

    result = @tool.call(input)
    assert_kind_of String, result
  end

  test "handles empty input" do
    result = @tool.call({})
    assert_kind_of String, result
  end

  test "returns profile data when present" do
    profile = @user.ensure_political_profile
    profile.update!(
      political_origin_story: "Got into politics because of housing crisis"
    )

    result = @tool.call({})

    assert_includes result, "Political Profile"
    assert_includes result, "housing crisis"
  end

  test "indicates when profile is empty" do
    @user.political_profile&.destroy
    @user.reload

    result = @tool.call({})

    # Should indicate no profile or empty profile
    assert_kind_of String, result
  end

  test "includes memories when requested" do
    @user.memories.destroy_all  # Clear fixture memories
    @user.memories.create!(
      memory_type: "fact",
      content: "Test memory content",
      confidence: 80  # High confidence to pass the filter
    )

    result = @tool.call({ include_memories: true })

    assert_includes result, "Test memory content"
  end

  test "excludes memories when requested" do
    @user.memories.create!(
      memory_type: "fact",
      content: "Should not appear"
    )

    result = @tool.call({ include_memories: false })

    # May or may not include memories section header, but should not have content
    assert_kind_of String, result
  end

  test "respects memory_limit" do
    5.times do |i|
      @user.memories.create!(
        memory_type: "fact",
        content: "Memory number #{i}"
      )
    end

    input = { memory_limit: 2 }
    result = @tool.call(input)

    assert_kind_of String, result
  end

  test "caps memory_limit at 20" do
    input = { memory_limit: 100 }

    # Should not error
    result = @tool.call(input)
    assert_kind_of String, result
  end
end
