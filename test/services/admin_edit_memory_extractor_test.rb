require "test_helper"

class AdminEditMemoryExtractorTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @email = UserEmail.create!(
      user: users(:verified_user),
      email_type: "response",
      status: "approved",
      generated_body: "Thanks for joining!",
      final_body: "Hey! Kevin is great — I know him from back in the day. Welcome aboard.",
      edited_by: @admin
    )
    @email.compute_diff!
  end

  test "extracts memories from diff additions" do
    mock_response = {
      content: '[{"content":"Knows Kevin personally","category":"personal","confidence":85}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = AdminEditMemoryExtractor.new(@email).extract!

    assert_equal 1, memories.size
    assert_equal "Knows Kevin personally", memories.first.content
    assert_equal @admin.id, memories.first.user_id
    assert_equal "admin_edit:#{@email.id}", memories.first.source_context
  end

  test "memories created with confidence 90 by default" do
    mock_response = {
      content: '[{"content":"Knows the mayor","category":"influence"}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    memories = AdminEditMemoryExtractor.new(@email).extract!

    assert_equal 90, memories.first.confidence
  end

  test "skips when no admin" do
    @email.update!(edited_by: nil)

    result = AdminEditMemoryExtractor.new(@email).extract!
    assert_equal [], result
  end

  test "skips when no diff" do
    @email.update!(diff: nil)

    result = AdminEditMemoryExtractor.new(@email).extract!
    assert_equal [], result
  end

  test "skips trivial edits under 20 chars" do
    @email.update!(
      generated_body: "Hello there.",
      final_body: "Hello there!"
    )
    @email.compute_diff!

    AnthropicAdapter.any_instance.expects(:chat).never

    result = AdminEditMemoryExtractor.new(@email).extract!
    assert_equal [], result
  end

  test "parses only + lines and excludes +++ headers" do
    extractor = AdminEditMemoryExtractor.new(@email)
    diff_text = <<~DIFF
      --- a/generated
      +++ b/final
      @@ -1,2 +1,3 @@
      -Thanks for joining!
      +Hey! Kevin is great.
      +Welcome aboard.
       Some unchanged line.
    DIFF

    additions = extractor.send(:extract_additions, diff_text)
    assert_includes additions, "Hey! Kevin is great."
    assert_includes additions, "Welcome aboard."
    refute_includes additions, "b/final"
    refute_includes additions, "Thanks for joining!"
  end

  test "handles malformed JSON" do
    mock_response = { content: "Not valid JSON at all" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = AdminEditMemoryExtractor.new(@email).extract!
    assert_equal [], result
  end

  test "handles empty JSON array" do
    mock_response = { content: "[]" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = AdminEditMemoryExtractor.new(@email).extract!
    assert_equal [], result
  end

  test "uses Haiku model" do
    adapter = mock("adapter")
    adapter.stubs(:chat).returns({ content: "[]" })

    AnthropicAdapter.expects(:new).with(model: AnthropicAdapter::MODEL_HAIKU).returns(adapter)

    AdminEditMemoryExtractor.new(@email).extract!
  end
end
