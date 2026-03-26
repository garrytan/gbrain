require "test_helper"

class PostWriterTools::SetVoiceContextToolTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @post = posts(:published_post)
    @conversation = ChatConversation.create!(
      user: @admin, context_type: "Post", context_id: @post.id
    )
    @tool = PostWriterTools::SetVoiceContextTool.new(user: @admin, post: @post, conversation: @conversation)
  end

  test "sets voice_id on conversation metadata" do
    voice = WritingVoice.active.first
    skip "No active voices in fixtures" unless voice

    result = @tool.call({ "voice_id" => voice.id })
    @conversation.reload
    assert_equal voice.id, @conversation.metadata["voice_override_id"]
    assert_includes result, voice.name
  end

  test "sets context_id on conversation metadata" do
    ctx = WritingContext.first
    skip "No contexts in fixtures" unless ctx

    result = @tool.call({ "context_id" => ctx.id })
    @conversation.reload
    assert_equal ctx.id, @conversation.metadata["context_override_id"]
    assert_includes result, ctx.name
  end

  test "clears voice when set to null" do
    @conversation.update!(metadata: { "voice_override_id" => 999 })

    result = @tool.call({ "voice_id" => nil })
    @conversation.reload
    assert_nil @conversation.metadata["voice_override_id"]
    assert_includes result.downcase, "default"
  end

  test "clears context when set to null" do
    @conversation.update!(metadata: { "context_override_id" => 999 })

    result = @tool.call({ "context_id" => nil })
    @conversation.reload
    assert_nil @conversation.metadata["context_override_id"]
    assert_includes result.downcase, "default"
  end

  test "returns error for invalid voice_id" do
    result = @tool.call({ "voice_id" => 999999 })
    assert_includes result.downcase, "not found"
  end

  test "returns error for invalid context_id" do
    result = @tool.call({ "context_id" => 999999 })
    assert_includes result.downcase, "not found"
  end

  test "lists available voices and contexts when no input" do
    result = @tool.call({})
    assert_includes result.downcase, "voice"
    assert_includes result.downcase, "context"
  end

  test "sets both voice and context in one call" do
    voice = WritingVoice.active.first
    ctx = WritingContext.first
    skip "No active voices or contexts in fixtures" unless voice && ctx

    result = @tool.call({ "voice_id" => voice.id, "context_id" => ctx.id })
    @conversation.reload
    assert_equal voice.id, @conversation.metadata["voice_override_id"]
    assert_equal ctx.id, @conversation.metadata["context_override_id"]
  end

  test "tool definition has correct name and schema" do
    assert_equal "set_voice_context", PostWriterTools::SetVoiceContextTool.name
    schema = PostWriterTools::SetVoiceContextTool.input_schema
    assert schema[:properties].key?(:voice_id)
    assert schema[:properties].key?(:context_id)
  end

  test "voice_id 0 returns not found" do
    result = @tool.call({ "voice_id" => 0 })
    assert_equal "Voice #0 not found or not active.", result
    @conversation.reload
    assert_nil @conversation.metadata["voice_override_id"]
  end

  test "both voice and context set to nil simultaneously clears both" do
    @conversation.update!(metadata: { "voice_override_id" => 999, "context_override_id" => 888 })

    result = @tool.call({ "voice_id" => nil, "context_id" => nil })
    @conversation.reload
    assert_nil @conversation.metadata["voice_override_id"]
    assert_nil @conversation.metadata["context_override_id"]
    assert_includes result, "Voice reset to default."
    assert_includes result, "Context reset to default."
  end

  test "existing metadata keys preserved on voice override" do
    voice = WritingVoice.active.first
    skip "No active voices in fixtures" unless voice

    @conversation.update!(metadata: { "custom_flag" => true, "some_other_key" => "hello" })

    @tool.call({ "voice_id" => voice.id })
    @conversation.reload
    assert_equal voice.id, @conversation.metadata["voice_override_id"]
    assert_equal true, @conversation.metadata["custom_flag"]
    assert_equal "hello", @conversation.metadata["some_other_key"]
  end
end
