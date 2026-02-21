require "test_helper"

class MemoryExtractionServiceTest < ActiveSupport::TestCase
  # ─────────────────────────────────────────────────────────
  # Successful extraction
  # ─────────────────────────────────────────────────────────

  test "extracts memories from substantive text" do
    mock_response = {
      content: '[{"content":"Supports SB 423 housing bill","category":"issue","confidence":80},{"content":"Lives in the Sunset district","category":"personal","confidence":75}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "I'm a big supporter of SB 423. I've lived in the Sunset for 10 years.",
      context: "Comment on: Housing Policy Article",
      sender_name: "Jane"
    )

    assert_equal 2, result.size
    assert_equal "Supports SB 423 housing bill", result[0]["content"]
    assert_equal "issue", result[0]["category"]
    assert_equal 80, result[0]["confidence"]
    assert_equal "Lives in the Sunset district", result[1]["content"]
  end

  test "returns correct hash keys" do
    mock_response = {
      content: '[{"content":"Prefers transit over driving","category":"behavior","confidence":65}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "I take BART every day, never drive.",
      context: "comment",
      sender_name: "Bob"
    )

    assert_equal 1, result.size
    memory = result.first
    assert_equal %w[category confidence content], memory.keys.sort
  end

  # ─────────────────────────────────────────────────────────
  # Empty / pleasantries
  # ─────────────────────────────────────────────────────────

  test "returns empty array for generic pleasantries" do
    mock_response = { content: "[]" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "Thanks! Great article.",
      context: "comment",
      sender_name: "Bob"
    )

    assert_equal [], result
  end

  # ─────────────────────────────────────────────────────────
  # JSON parsing edge cases
  # ─────────────────────────────────────────────────────────

  test "handles JSON wrapped in markdown code fences" do
    mock_response = {
      content: "```json\n[{\"content\":\"Supports housing reform\",\"category\":\"issue\",\"confidence\":80}]\n```"
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "I support housing reform.",
      context: "comment",
      sender_name: "Jane"
    )

    assert_equal 1, result.size
    assert_equal "Supports housing reform", result.first["content"]
  end

  test "returns empty array for malformed JSON" do
    mock_response = { content: "This is not JSON at all" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "Some text",
      context: "comment"
    )

    assert_equal [], result
  end

  test "extracts JSON array embedded in surrounding text" do
    mock_response = {
      content: 'Here are the extracted memories: [{"content":"Votes in every election","category":"voting","confidence":70}] Hope that helps!'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "I vote in every single election.",
      context: "email reply",
      sender_name: "Alice"
    )

    assert_equal 1, result.size
    assert_equal "Votes in every election", result.first["content"]
  end

  test "returns empty array for nil content in response" do
    mock_response = { content: nil }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(text: "test", context: "comment")
    assert_equal [], result
  end

  # ─────────────────────────────────────────────────────────
  # Participants (for email routing)
  # ─────────────────────────────────────────────────────────

  test "includes participant routing fields when participants provided" do
    mock_response = {
      content: '[{"content":"Alice works at City Hall","category":"civic","confidence":70,"for_email":"alice@example.com"}]'
    }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(
      text: "Alice mentioned she works at City Hall now.",
      context: "email reply",
      sender_name: "Bob",
      participants: ["alice@example.com"]
    )

    assert_equal 1, result.size
    assert_equal "alice@example.com", result.first["for_email"]
  end

  test "passes participants to LLM prompt" do
    AnthropicAdapter.any_instance.expects(:chat).with(
      has_entries(
        system: includes("alice@example.com")
      )
    ).returns(content: "[]")

    MemoryExtractionService.extract(
      text: "test",
      context: "email reply",
      participants: ["alice@example.com"]
    )
  end

  test "omits participant note when no participants" do
    AnthropicAdapter.any_instance.expects(:chat).with(
      has_entries(
        system: Not(includes("for_email"))
      )
    ).returns(content: "[]")

    MemoryExtractionService.extract(
      text: "test",
      context: "comment"
    )
  end

  # ─────────────────────────────────────────────────────────
  # Context in prompt
  # ─────────────────────────────────────────────────────────

  test "includes context in system prompt" do
    AnthropicAdapter.any_instance.expects(:chat).with(
      has_entries(
        system: includes("Comment on: Housing Crisis Article")
      )
    ).returns(content: "[]")

    MemoryExtractionService.extract(
      text: "Great article!",
      context: "Comment on: Housing Crisis Article"
    )
  end

  test "includes sender name in user message" do
    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |kwargs|
      captured_messages = kwargs[:messages]
      true
    }.returns(content: "[]")

    MemoryExtractionService.extract(
      text: "I support YIMBY.",
      context: "comment",
      sender_name: "Jane"
    )

    assert captured_messages.present?
    assert_includes captured_messages.first[:content], "Jane"
  end

  test "uses 'User' as default sender name" do
    captured_messages = nil
    AnthropicAdapter.any_instance.stubs(:chat).with { |kwargs|
      captured_messages = kwargs[:messages]
      true
    }.returns(content: "[]")

    MemoryExtractionService.extract(
      text: "I support YIMBY.",
      context: "comment"
    )

    assert captured_messages.present?
    assert_includes captured_messages.first[:content], "User"
  end

  # ─────────────────────────────────────────────────────────
  # Error handling
  # ─────────────────────────────────────────────────────────

  test "handles LLM failure gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API down"))

    result = MemoryExtractionService.extract(
      text: "Important political opinion here",
      context: "comment",
      sender_name: "Bob"
    )

    assert_equal [], result
  end

  test "handles JSON parse error gracefully" do
    mock_response = { content: "[{broken json" }
    AnthropicAdapter.any_instance.stubs(:chat).returns(mock_response)

    result = MemoryExtractionService.extract(text: "test", context: "comment")
    assert_equal [], result
  end
end
