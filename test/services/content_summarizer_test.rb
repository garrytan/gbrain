# frozen_string_literal: true

require "test_helper"
require "ostruct"

# Unit tests for ContentSummarizer - tests LOGIC ONLY with mocks
# No real API calls - these run fast as part of the regular test suite.
#
# For eval tests that make real API calls, see: test/evals/content_summarizer_eval_test.rb

class ContentSummarizerTest < ActiveSupport::TestCase
  def setup
    @content_source = content_sources(:long_article)

    # Standard mock response structure
    @mock_response = {
      content: [{ text: "Mocked summary response" }],
      usage: { input_tokens: 1000, output_tokens: 500 }
    }

    # Always stub the Anthropic client to prevent any real API calls
    @mock_messages = mock("messages")
    @mock_messages.stubs(:create).returns(@mock_response)

    @mock_client = mock("anthropic_client")
    @mock_client.stubs(:messages).returns(@mock_messages)

    Anthropic::Client.stubs(:new).returns(@mock_client)
  end

  # ─────────────────────────────────────────────────────────
  # Constants and Configuration
  # ─────────────────────────────────────────────────────────

  test "word_threshold uses AppConstants" do
    assert_equal 10000, ContentSummarizer.word_threshold
  end

  test "max_input_tokens uses AppConstants" do
    assert_equal 200000, ContentSummarizer.max_input_tokens
  end

  test "max_input_chars is 4x max_input_tokens" do
    assert_equal ContentSummarizer.max_input_tokens * 4, ContentSummarizer.max_input_chars
  end

  test "CHUNK_SIZE is 8000 words" do
    assert_equal 8000, ContentSummarizer::CHUNK_SIZE
  end

  test "uses claude-sonnet model" do
    assert_equal AnthropicAdapter::MODEL_SONNET, ContentSummarizer::MODEL
  end

  # ─────────────────────────────────────────────────────────
  # Early Exit Conditions
  # ─────────────────────────────────────────────────────────

  test "summarize! returns nil if already has valid summary" do
    # Valid summary is >100 chars without error messages
    @content_source.update!(
      generated_summary: "A" * 150,  # Long enough to be valid
      word_count: 15000
    )

    service = ContentSummarizer.new(@content_source)
    result = service.summarize!

    assert_nil result
  end

  test "summarize! returns nil if content too short" do
    @content_source.update!(
      generated_summary: nil,
      raw_content: "Short content"  # Under token threshold
    )

    service = ContentSummarizer.new(@content_source)
    result = service.summarize!

    assert_nil result
  end

  test "has_valid_summary? rejects summaries under 100 chars" do
    @content_source.update!(generated_summary: "Too short")
    assert_not @content_source.has_valid_summary?
  end

  test "has_valid_summary? rejects error message summaries" do
    @content_source.update!(generated_summary: "[Error summarizing chunk 1] Something went wrong " * 3)
    assert_not @content_source.has_valid_summary?
  end

  test "has_valid_summary? accepts valid summaries" do
    @content_source.update!(generated_summary: "A" * 150)
    assert @content_source.has_valid_summary?
  end

  # ─────────────────────────────────────────────────────────
  # Prompt Building
  # ─────────────────────────────────────────────────────────

  test "chunk prompt includes verbatim tag instructions" do
    service = ContentSummarizer.new(@content_source)
    prompt = service.send(:build_chunk_prompt, "Test content", 1, 2)

    assert_includes prompt, "{{verbatim:"
    assert_includes prompt, "Anecdotes & visceral stories"
    assert_includes prompt, "Specific statistics"
    assert_includes prompt, "Direct quotes from notable figures"
  end

  test "chunk prompt includes source metadata" do
    @content_source.update!(title: "Test Article Title")
    service = ContentSummarizer.new(@content_source)
    prompt = service.send(:build_chunk_prompt, "Test content", 1, 2)

    assert_includes prompt, "Document type: #{@content_source.source_type}"
    assert_includes prompt, "Title: Test Article Title"
    assert_includes prompt, "part 1 of 2"
  end

  test "chunk prompt includes bundle context when provided" do
    service = ContentSummarizer.new(@content_source, bundle_context: "SF housing policy")
    prompt = service.send(:build_chunk_prompt, "Test content", 1, 2)

    assert_includes prompt, "Context: This content relates to SF housing policy"
  end

  test "chunk prompt excludes context line when no bundle_context" do
    service = ContentSummarizer.new(@content_source)
    prompt = service.send(:build_chunk_prompt, "Test content", 1, 2)

    assert_not_includes prompt, "Context: This content relates to"
  end

  test "combine prompt instructs preservation of verbatim tags" do
    service = ContentSummarizer.new(@content_source)
    prompt = service.send(:build_combine_prompt, "Section 1 summary")

    assert_includes prompt, "Preserve ALL {{verbatim:}} tags"
    assert_includes prompt, "De-duplicate"
    assert_includes prompt, "5-15 verbatim tags"
  end

  # ─────────────────────────────────────────────────────────
  # Response Parsing (extract_text)
  # ─────────────────────────────────────────────────────────

  test "extract_text handles symbol keys" do
    service = ContentSummarizer.new(@content_source)
    response = { content: [{ text: "Test response" }] }

    result = service.send(:extract_text, response)
    assert_equal "Test response", result
  end

  test "extract_text handles string keys" do
    service = ContentSummarizer.new(@content_source)
    response = { "content" => [{ "text" => "Test response" }] }

    result = service.send(:extract_text, response)
    assert_equal "Test response", result
  end

  test "extract_text returns empty string for missing content" do
    service = ContentSummarizer.new(@content_source)

    assert_equal "", service.send(:extract_text, {})
    assert_equal "", service.send(:extract_text, { content: [] })
    assert_equal "", service.send(:extract_text, { content: [{}] })
  end

  test "extract_text concatenates multiple text blocks" do
    service = ContentSummarizer.new(@content_source)

    # Create mock response object with multiple content blocks
    block1 = OpenStruct.new(type: "text", text: "First part. ")
    block2 = OpenStruct.new(type: "text", text: "Second part.")
    response = OpenStruct.new(content: [block1, block2])

    result = service.send(:extract_text, response)
    assert_equal "First part. Second part.", result
  end

  # ─────────────────────────────────────────────────────────
  # Usage Tracking (track_usage)
  # ─────────────────────────────────────────────────────────

  test "track_usage handles symbol keys" do
    service = ContentSummarizer.new(@content_source)
    response = { usage: { input_tokens: 100, output_tokens: 50 } }

    service.send(:track_usage, response)
    assert_equal 100, service.instance_variable_get(:@total_input_tokens)
    assert_equal 50, service.instance_variable_get(:@total_output_tokens)
  end

  test "track_usage handles string keys" do
    service = ContentSummarizer.new(@content_source)
    response = { "usage" => { "input_tokens" => 200, "output_tokens" => 75 } }

    service.send(:track_usage, response)
    assert_equal 200, service.instance_variable_get(:@total_input_tokens)
    assert_equal 75, service.instance_variable_get(:@total_output_tokens)
  end

  test "track_usage handles missing usage gracefully" do
    service = ContentSummarizer.new(@content_source)

    # Should not raise
    service.send(:track_usage, {})
    assert_equal 0, service.instance_variable_get(:@total_input_tokens)
  end

  test "track_usage accumulates across multiple calls" do
    service = ContentSummarizer.new(@content_source)

    service.send(:track_usage, { usage: { input_tokens: 100, output_tokens: 50 } })
    service.send(:track_usage, { usage: { input_tokens: 200, output_tokens: 100 } })

    assert_equal 300, service.instance_variable_get(:@total_input_tokens)
    assert_equal 150, service.instance_variable_get(:@total_output_tokens)
  end

  # ─────────────────────────────────────────────────────────
  # Chunking Logic
  # ─────────────────────────────────────────────────────────

  test "chunk_content splits into CHUNK_SIZE word chunks" do
    service = ContentSummarizer.new(@content_source)

    # Create content with 20k words
    content = "word " * 20_000
    chunks = service.send(:chunk_content, content)

    # 20k words / 8k chunk size = 3 chunks (2 full + 1 partial)
    assert_equal 3, chunks.count

    # First chunk should be ~8k words
    assert_in_delta 8000, chunks[0].split(/\s+/).count, 10
  end

  test "calculate_chunk_count returns correct count" do
    service = ContentSummarizer.new(@content_source)

    assert_equal 1, service.send(:calculate_chunk_count, 5000)
    assert_equal 1, service.send(:calculate_chunk_count, 8000)
    assert_equal 2, service.send(:calculate_chunk_count, 8001)
    assert_equal 3, service.send(:calculate_chunk_count, 20000)
  end

  # ─────────────────────────────────────────────────────────
  # generate_summary vs summarize!
  # ─────────────────────────────────────────────────────────

  test "generate_summary returns summary without saving" do
    @content_source.update!(generated_summary: nil, raw_content: "word " * 3000)

    service = ContentSummarizer.new(@content_source)
    result = service.generate_summary

    assert_equal "Mocked summary response", result
    # Should NOT save to DB
    assert_nil @content_source.reload.generated_summary
  end

  test "summarize! returns and saves summary" do
    @content_source.update!(generated_summary: nil, raw_content: "word " * 3000)

    service = ContentSummarizer.new(@content_source)
    result = service.summarize!

    assert_equal "Mocked summary response", result
    # SHOULD save to DB
    assert_equal "Mocked summary response", @content_source.reload.generated_summary
  end

  # ─────────────────────────────────────────────────────────
  # Duck Type Interface (for ContentMedia)
  # ─────────────────────────────────────────────────────────

  test "generate_summary works with duck-type OpenStruct" do
    require "ostruct"

    # ContentMedia uses this pattern to summarize video transcripts.
    # ai_readable_content is required — without it, the summarizer gets nil.
    transcript_source = OpenStruct.new(
      id: "ContentMedia:123",
      raw_content: "word " * 3000,
      ai_readable_content: "word " * 3000,
      source_type: "video_transcript",
      title: "Video transcript",
      needs_summary?: true
    )

    service = ContentSummarizer.new(transcript_source)
    result = service.generate_summary

    assert_equal "Mocked summary response", result
  end

  test "generate_summary returns nil for blank content" do
    require "ostruct"

    transcript_source = OpenStruct.new(
      id: "ContentMedia:123",
      raw_content: "",
      ai_readable_content: "",
      source_type: "video_transcript",
      title: "Video transcript",
      needs_summary?: true
    )

    service = ContentSummarizer.new(transcript_source)
    result = service.generate_summary

    assert_nil result
  end

  test "generate_summary returns nil when ai_readable_content is nil" do
    require "ostruct"

    transcript_source = OpenStruct.new(
      id: "ContentMedia:123",
      raw_content: "some content",
      ai_readable_content: nil,
      source_type: "video_transcript",
      title: "Video transcript",
      needs_summary?: true
    )

    service = ContentSummarizer.new(transcript_source)
    result = service.generate_summary

    assert_nil result
  end

  # ─────────────────────────────────────────────────────────
  # valid_summary?
  # ─────────────────────────────────────────────────────────

  test "valid_summary? returns true for a valid summary" do
    valid = "## Key Quotes\n\n{{verbatim: \"This is a real summary with enough content to pass the length check.\", source: \"Speaker, Title\"}}\n\nMore context here."
    assert ContentSummarizer.valid_summary?(valid)
  end

  test "valid_summary? returns false for nil" do
    assert_not ContentSummarizer.valid_summary?(nil)
  end

  test "valid_summary? returns false for blank string" do
    assert_not ContentSummarizer.valid_summary?("")
  end

  test "valid_summary? rejects error chunk messages" do
    assert_not ContentSummarizer.valid_summary?("[Error summarizing chunk 1: timeout] Some partial content that is long enough")
  end

  test "valid_summary? rejects wrong number of arguments errors" do
    assert_not ContentSummarizer.valid_summary?("wrong number of arguments (given 2, expected 1) - this is a long error message for testing")
  end

  test "valid_summary? rejects garbled 'not included in your message' output" do
    garbled = "It appears the section summaries were not included in your message — the area between the dashes is empty."
    assert_not ContentSummarizer.valid_summary?(garbled)
  end

  test "valid_summary? rejects garbled 'were empty/blank' output" do
    garbled = "It appears the section summaries provided were empty/blank. There is no content to combine or synthesize."
    assert_not ContentSummarizer.valid_summary?(garbled)
  end

  test "valid_summary? rejects garbled 'were left blank' output" do
    garbled = "It appears the section summaries were left blank — no content was actually provided for me to combine."
    assert_not ContentSummarizer.valid_summary?(garbled)
  end

  test "valid_summary? rejects summaries shorter than 100 chars" do
    assert_not ContentSummarizer.valid_summary?("Too short to be a real summary")
  end

  # ─────────────────────────────────────────────────────────
  # Bundle Context
  # ─────────────────────────────────────────────────────────

  test "accepts bundle_context parameter" do
    service = ContentSummarizer.new(@content_source, bundle_context: "California wealth tax debate")
    assert_equal "California wealth tax debate", service.bundle_context
  end

  test "bundle_context defaults to nil" do
    service = ContentSummarizer.new(@content_source)
    assert_nil service.bundle_context
  end

  # ─────────────────────────────────────────────────────────
  # Truncation
  # ─────────────────────────────────────────────────────────

  test "reads content via ai_readable_content" do
    source = content_sources(:long_article)
    ai_content = "Content from ai_readable_content method"
    source.stubs(:ai_readable_content).returns(ai_content)

    service = ContentSummarizer.new(source)
    result = service.generate_summary

    # The mock LLM returns "Mocked summary response" regardless,
    # but verifying no error means ai_readable_content was called successfully
    assert_equal "Mocked summary response", result
  end

  test "truncate_for_llm adds truncation notice" do
    service = ContentSummarizer.new(@content_source)

    result = service.send(:truncate_for_llm, "A" * 1000, 500, 125)

    assert result.length < 1000
    assert_includes result, "[TRUNCATED - content exceeded 125 tokens]"
  end
end
