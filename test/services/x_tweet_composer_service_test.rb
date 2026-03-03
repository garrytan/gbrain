require "test_helper"

class XTweetComposerServiceTest < ActiveSupport::TestCase
  setup do
    @post = posts(:published_post)
    @post.update!(
      title: "SF Mayor Faces Historic Recall Challenge",
      subtitle: "Record voter turnout expected",
      structured_content: { "tldr" => "San Francisco voters may recall their mayor in a historic election." }
    )
  end

  # ─── Happy path: returns valid tweet text ──────────────────────

  test "compose! returns tweet text from LLM" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"tweet_text": "SF voters may recall their mayor. This is historic.", "strategy": "tldr"}',
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    result = XTweetComposerService.new(@post).compose!

    assert_kind_of String, result
    assert_equal "SF voters may recall their mayor. This is historic.", result
  end

  # ─── Validates character count ─────────────────────────────────

  test "compose! truncates text exceeding 255 chars" do
    long_text = "A" * 300
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "{\"tweet_text\": \"#{long_text}\", \"strategy\": \"custom\"}",
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    result = XTweetComposerService.new(@post).compose!

    assert XThread.weighted_char_count(result) <= XTweetComposerService::MAX_TEXT_CHARS,
      "Expected tweet text to be <= #{XTweetComposerService::MAX_TEXT_CHARS} chars, got #{XThread.weighted_char_count(result)}"
  end

  # ─── Handles LLM failures ─────────────────────────────────────

  test "compose! raises on unparseable JSON" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't generate a tweet right now.",
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    assert_raises(RuntimeError, /Could not parse tweet/) do
      XTweetComposerService.new(@post).compose!
    end
  end

  test "compose! raises on empty tweet text" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"tweet_text": "", "strategy": "tldr"}',
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    assert_raises(RuntimeError, /Empty tweet text/) do
      XTweetComposerService.new(@post).compose!
    end
  end

  test "compose! raises on LLM API error" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    assert_raises(StandardError, /API timeout/) do
      XTweetComposerService.new(@post).compose!
    end
  end

  # ─── Handles posts with missing fields ─────────────────────────

  test "compose! works with post that has no TLDR" do
    @post.update!(structured_content: {})

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"tweet_text": "SF Mayor faces recall. Historic moment.", "strategy": "title"}',
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    result = XTweetComposerService.new(@post).compose!
    assert_equal "SF Mayor faces recall. Historic moment.", result
  end

  # ─── Handles markdown code fences ──────────────────────────────

  test "compose! strips markdown code fences from response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "```json\n{\"tweet_text\": \"Clean tweet text.\", \"strategy\": \"custom\"}\n```",
      tool_use: nil,
      metadata: { model: "claude-sonnet-4-6", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    result = XTweetComposerService.new(@post).compose!
    assert_equal "Clean tweet text.", result
  end
end
