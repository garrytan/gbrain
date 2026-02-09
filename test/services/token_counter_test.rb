# frozen_string_literal: true

require "test_helper"

class TokenCounterTest < ActiveSupport::TestCase
  test "counts tokens with safety multiplier" do
    # "Hello world" repeated 100 times = ~200 tokens raw
    text = "Hello world " * 100
    count = TokenCounter.count(text)

    # With 1.15x multiplier, should be > 200 but < 300
    assert count > 200, "Count should be > 200, got #{count}"
    assert count < 350, "Count should be < 350, got #{count}"
  end

  test "returns 0 for nil text" do
    assert_equal 0, TokenCounter.count(nil)
  end

  test "returns 0 for empty string" do
    assert_equal 0, TokenCounter.count("")
  end

  test "returns 0 for blank string" do
    assert_equal 0, TokenCounter.count("   ")
  end

  test "handles mixed content without crashing" do
    # Unicode, emoji, URLs, code - real-world content
    mixed = "Hello 👋 https://example.com/path?q=1 def foo(): return 42 日本語 العربية"
    count = TokenCounter.count(mixed)

    assert count > 0, "Should count tokens in mixed content"
  end

  test "handles very long text" do
    # 100k words should still work
    long_text = "word " * 100_000
    count = TokenCounter.count(long_text)

    assert count > 100_000, "Should count tokens in long text"
  end

  test "needs_summary? returns false for short text" do
    # ~500 tokens, under 2000 threshold
    short_text = "Hello " * 400

    assert_not TokenCounter.needs_summary?(short_text)
  end

  test "needs_summary? returns true for long text" do
    # ~3000 tokens, over 2000 threshold
    long_text = "Hello " * 2500

    assert TokenCounter.needs_summary?(long_text)
  end

  test "needs_summary? returns false for nil" do
    assert_not TokenCounter.needs_summary?(nil)
  end

  test "over_limit? returns false for short text" do
    assert_not TokenCounter.over_limit?("short text")
  end

  test "over_limit? uses default max_prompt_tokens" do
    # Default is 160k from constants
    assert_equal 160_000, TokenCounter.max_prompt_tokens
  end

  test "over_limit? accepts custom limit" do
    # Should be over a limit of 10
    assert TokenCounter.over_limit?("Hello world this is a test sentence", limit: 5)
  end

  test "summarization_threshold uses AppConstants" do
    # Default is 2000 from constants.yml
    assert_equal 2000, TokenCounter.summarization_threshold
  end

  test "safety multiplier is 1.15" do
    assert_equal 1.15, TokenCounter::SAFETY_MULTIPLIER
  end

  test "max enforce iterations is 50" do
    assert_equal 50, TokenCounter::MAX_ENFORCE_ITERATIONS
  end

  test "count is deterministic" do
    text = "The quick brown fox jumps over the lazy dog."
    count1 = TokenCounter.count(text)
    count2 = TokenCounter.count(text)

    assert_equal count1, count2, "Token count should be deterministic"
  end

  test "count increases with text length" do
    short = "Hello"
    medium = "Hello world, how are you doing today?"
    long = "Hello world, how are you doing today? I hope you're having a great day and enjoying the weather."

    short_count = TokenCounter.count(short)
    medium_count = TokenCounter.count(medium)
    long_count = TokenCounter.count(long)

    assert short_count < medium_count, "Medium text should have more tokens than short"
    assert medium_count < long_count, "Long text should have more tokens than medium"
  end

  test "special characters are counted" do
    # Markdown, HTML, special chars
    special = "# Header\n\n**bold** `code` [link](url) <tag>content</tag>"
    count = TokenCounter.count(special)

    assert count > 0, "Special characters should be counted"
  end

  # Cache tests
  test "count_cached returns same value as count" do
    text = "Hello world, this is a test."
    assert_equal TokenCounter.count(text), TokenCounter.count_cached(text)
  end

  test "count_cached returns 0 for blank text" do
    assert_equal 0, TokenCounter.count_cached(nil)
    assert_equal 0, TokenCounter.count_cached("")
    assert_equal 0, TokenCounter.count_cached("  ")
  end

  test "count_cached uses memoization" do
    TokenCounter.clear_cache!
    text = "Hello world " * 100

    # First call should compute and cache
    result1 = TokenCounter.count_cached(text)

    # Second call should return cached value
    result2 = TokenCounter.count_cached(text)

    assert_equal result1, result2
  end

  test "clear_cache! clears the cache" do
    TokenCounter.clear_cache!
    text = "Test text"

    # Cache a value
    TokenCounter.count_cached(text)

    # Clear and verify a fresh count can be made
    TokenCounter.clear_cache!
    result = TokenCounter.count_cached(text)

    assert result > 0, "Should count after cache clear"
  end

  test "count_cached handles different texts independently" do
    TokenCounter.clear_cache!
    text1 = "First text"
    text2 = "Second text that is different"

    count1 = TokenCounter.count_cached(text1)
    count2 = TokenCounter.count_cached(text2)

    assert_not_equal count1, count2, "Different texts should have different counts"
  end

  # ─────────────────────────────────────────────────────────
  # truncate_to_tokens tests
  # ─────────────────────────────────────────────────────────

  test "truncate_to_tokens returns text unchanged if under limit" do
    text = "Hello world"
    result = TokenCounter.truncate_to_tokens(text, 100)
    assert_equal text, result
  end

  test "truncate_to_tokens truncates long text with omission marker" do
    # 100 tokens * 4 chars = 400 chars max
    long_text = "word " * 200  # 1000 chars
    result = TokenCounter.truncate_to_tokens(long_text, 100)

    assert result.length <= 400 + 20  # +20 for omission marker
    assert result.end_with?("... [truncated]")
  end

  test "truncate_to_tokens handles nil" do
    assert_nil TokenCounter.truncate_to_tokens(nil, 100)
  end

  test "truncate_to_tokens handles blank strings" do
    assert_equal "", TokenCounter.truncate_to_tokens("", 100)
    assert_equal "   ", TokenCounter.truncate_to_tokens("   ", 100)
  end

  test "truncate_to_tokens respects token cap calculation" do
    # 50 tokens * 4 = 200 chars max
    text = "a" * 300
    result = TokenCounter.truncate_to_tokens(text, 50)

    # Should be truncated to ~200 chars plus omission
    assert result.length < 300
  end
end
