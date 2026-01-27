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

  test "links memory to channel when channel_name provided" do
    input = {
      memory_type: :fact,
      category: :issue,
      content: "User is interested in housing policy",
      channel_name: "housing"
    }

    @tool.call(input)

    memory = @user.memories.last
    assert_equal channels(:housing), memory.channel
  end

  test "links memory to channel by content when content matches channel name" do
    # Use criminal_justice which doesn't have existing fixture memories
    cj_channel = channels(:criminal_justice)

    input = {
      memory_type: :insight,
      category: :issue,
      content: "criminal_justice"  # Content matches channel name exactly
    }

    result = @tool.call(input)
    assert_includes result, "Saved new insight"

    memory = @user.memories.find_by(content: "criminal_justice")
    assert_not_nil memory
    # Should find criminal_justice channel via exact name match
    assert_equal cj_channel, memory.channel
  end

  test "does not create channel preference for interest without explicit stance" do
    housing = channels(:housing)
    initial_pref_count = @user.channel_preferences.where(channel: housing).count

    input = {
      memory_type: :insight,
      category: :issue,
      content: "User asked about the housing situation in SF",
      channel_name: "housing"
    }

    @tool.call(input)

    memory = @user.memories.last
    assert_equal housing, memory.channel

    # Should NOT create a UserChannelPreference - no explicit stance
    assert_equal initial_pref_count, @user.channel_preferences.where(channel: housing).count
  end

  test "creates channel preference when explicit support stance" do
    public_safety = channels(:public_safety)
    # Clear any existing preferences
    @user.channel_preferences.where(channel: public_safety).destroy_all

    # Use a unique content that won't match any fixture
    input = {
      memory_type: :preference,
      category: :issue,
      content: "I support increasing SFPD staffing levels immediately",
      channel_name: "public_safety"
    }

    result = @tool.call(input)
    assert_includes result, "Saved new preference", "Should create new memory, not reinforce"

    memory = @user.memories.find_by(content: "I support increasing SFPD staffing levels immediately")
    assert_not_nil memory, "Memory should have been created"
    assert_equal public_safety, memory.channel, "Memory should be linked to channel"

    # Should create UserChannelPreference with support stance
    pref = @user.channel_preferences.find_by(channel: public_safety)
    assert_not_nil pref, "Should have created UserChannelPreference"
    assert_equal "support", pref.stance
  end

  test "creates channel preference when explicit oppose stance" do
    housing = channels(:housing)

    input = {
      memory_type: :preference,
      category: :issue,
      content: "I'm against all this new development in my neighborhood",
      channel_name: "housing"
    }

    @tool.call(input)

    memory = @user.memories.last
    assert_equal housing, memory.channel

    # Should create UserChannelPreference with oppose stance
    pref = @user.channel_preferences.find_by(channel: housing)
    assert_not_nil pref
    assert_equal "oppose", pref.stance
  end

  test "handles new category types" do
    # voting category
    input = { memory_type: :fact, category: :voting, content: "Registered to vote in California last month" }
    result = @tool.call(input)
    assert_includes result, "Saved new fact"
    assert_equal "voting", @user.memories.last.category

    # civic category
    input = { memory_type: :insight, category: :civic, content: "Plans to volunteer for a campaign next week" }
    result = @tool.call(input)
    assert_includes result, "Saved new insight"
    assert_equal "civic", @user.memories.last.category

    # influence category
    input = { memory_type: :fact, category: :influence, content: "Runs a local WhatsApp group with 200 members" }
    result = @tool.call(input)
    assert_includes result, "Saved new fact"
    assert_equal "influence", @user.memories.last.category

    # product category
    input = { memory_type: :preference, category: :product, content: "Wishes there was a dark mode for the app" }
    result = @tool.call(input)
    assert_includes result, "Saved new preference"
    assert_equal "product", @user.memories.last.category
  end

  test "explicit channel_name links even for non-issue categories" do
    input = {
      memory_type: :fact,
      category: :civic,
      content: "User donated to a housing advocacy campaign",
      channel_name: "housing"
    }

    @tool.call(input)

    memory = @user.memories.last
    # Explicit channel_name is respected for any category
    assert_equal channels(:housing), memory.channel
  end

  test "no auto-detection of channel for civic category" do
    input = {
      memory_type: :fact,
      category: :civic,
      content: "User donated to a housing campaign"
      # No channel_name, so no channel link even though content mentions housing
    }

    @tool.call(input)

    memory = @user.memories.last
    # No channel auto-detection for civic category
    assert_nil memory.channel
  end
end
