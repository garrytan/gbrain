# frozen_string_literal: true

require "test_helper"

class ContentSummarizerTest < ActiveSupport::TestCase
  def setup
    @content_source = content_sources(:long_article)

    # Stub Anthropic API (uses symbol keys)
    @mock_response = {
      content: [{ text: "Summary with {{verbatim: \"Test quote\", source: \"Speaker Name, Title\"}}" }],
      usage: { input_tokens: 1000, output_tokens: 500 }
    }
  end

  test "does not summarize if already has summary" do
    @content_source.update!(generated_summary: "Existing summary", word_count: 15000)

    service = ContentSummarizer.new(@content_source)

    # Should return early without calling API
    assert_nil service.summarize!
  end

  test "does not summarize if below word threshold" do
    @content_source.update!(generated_summary: nil, word_count: 5000)

    service = ContentSummarizer.new(@content_source)

    # Should return early without calling API
    assert_nil service.summarize!
  end

  test "word_threshold uses AppConstants" do
    # Default is 10000 from constants.yml
    assert_equal 10000, ContentSummarizer.word_threshold
  end

  test "max_input_tokens uses AppConstants" do
    # Default is 200000 from constants.yml
    assert_equal 200000, ContentSummarizer.max_input_tokens
  end

  test "max_input_chars is 4x max_input_tokens" do
    assert_equal ContentSummarizer.max_input_tokens * 4, ContentSummarizer.max_input_chars
  end

  test "summarize produces verbatim tags" do
    @content_source.update!(generated_summary: nil, word_count: 15000)
    @content_source.update!(raw_content: "A" * 50000) # ~12k words

    # Mock the API response with verbatim tags (uses symbol keys)
    chunk_response = {
      content: [{ text: "Chunk summary with {{verbatim: \"Important quote about taxes\", source: \"CEO Name, Company\"}}" }],
      usage: { input_tokens: 500, output_tokens: 200 }
    }

    combine_response = {
      content: [{ text: "## Key Quotes\n\n{{verbatim: \"Important quote about taxes\", source: \"CEO Name, Company\"}}\n\n## Main Narrative\n\nSummary text..." }],
      usage: { input_tokens: 800, output_tokens: 400 }
    }

    mock_messages = mock("messages")
    mock_messages.stubs(:create).returns(chunk_response, combine_response)

    mock_client = mock("anthropic_client")
    mock_client.stubs(:messages).returns(mock_messages)

    Anthropic::Client.stubs(:new).returns(mock_client)

    service = ContentSummarizer.new(@content_source)
    result = service.summarize!

    assert_includes result, "{{verbatim:"
    assert @content_source.reload.generated_summary.present?
  end

  test "truncates content over max input chars" do
    @content_source.update!(generated_summary: nil, word_count: 15000)

    # Create content that exceeds max chars (200k tokens * 4 = 800k chars)
    huge_content = "A" * 900_000
    @content_source.update!(raw_content: huge_content)

    chunk_response = {
      content: [{ text: "Truncated chunk summary" }],
      usage: { input_tokens: 500, output_tokens: 200 }
    }

    combine_response = {
      content: [{ text: "Final summary" }],
      usage: { input_tokens: 300, output_tokens: 100 }
    }

    mock_messages = mock("messages")
    mock_messages.stubs(:create).returns(chunk_response, combine_response)

    mock_client = mock("anthropic_client")
    mock_client.stubs(:messages).returns(mock_messages)

    Anthropic::Client.stubs(:new).returns(mock_client)

    # Stub Sentry to verify it's called
    if defined?(Sentry)
      Sentry.expects(:capture_message).with("ContentSummarizer input truncated", has_key(:extra)).once
    end

    service = ContentSummarizer.new(@content_source)
    service.summarize!
  end

  test "accepts bundle_context parameter" do
    @content_source.update!(generated_summary: nil, word_count: 15000)
    @content_source.update!(raw_content: "A" * 50000)

    mock_messages = mock("messages")
    mock_messages.stubs(:create).returns(@mock_response)

    mock_client = mock("anthropic_client")
    mock_client.stubs(:messages).returns(mock_messages)

    Anthropic::Client.stubs(:new).returns(mock_client)

    service = ContentSummarizer.new(@content_source, bundle_context: "California wealth tax debate")
    assert_equal "California wealth tax debate", service.bundle_context
  end

  test "logs cost estimates" do
    @content_source.update!(generated_summary: nil, word_count: 15000)
    @content_source.update!(raw_content: "A" * 50000)

    chunk_response = {
      content: [{ text: "Chunk summary" }],
      usage: { input_tokens: 1000, output_tokens: 500 }
    }

    combine_response = {
      content: [{ text: "Final summary" }],
      usage: { input_tokens: 800, output_tokens: 400 }
    }

    mock_messages = mock("messages")
    mock_messages.stubs(:create).returns(chunk_response, combine_response)

    mock_client = mock("anthropic_client")
    mock_client.stubs(:messages).returns(mock_messages)

    Anthropic::Client.stubs(:new).returns(mock_client)

    service = ContentSummarizer.new(@content_source, verbose: true)
    service.summarize!

    # Verify the cost logging happened (checking instance variables)
    # Total should be sum of both calls
    assert service.instance_variable_get(:@total_input_tokens) > 0
    assert service.instance_variable_get(:@total_output_tokens) > 0
  end

  test "chunk prompt includes verbatim tag instructions" do
    @content_source.update!(generated_summary: nil, word_count: 15000)

    service = ContentSummarizer.new(@content_source)
    prompt = service.send(:build_chunk_prompt, "Test content", 1, 2)

    assert_includes prompt, "{{verbatim:"
    assert_includes prompt, "Anecdotes & visceral stories"
    assert_includes prompt, "Specific statistics"
    assert_includes prompt, "Direct quotes from notable figures"
  end

  test "combine prompt preserves verbatim tags" do
    @content_source.update!(generated_summary: nil, word_count: 15000)

    service = ContentSummarizer.new(@content_source)
    prompt = service.send(:build_combine_prompt, "Section 1 summary with {{verbatim: \"quote\"}}")

    assert_includes prompt, "Preserve ALL {{verbatim:}} tags"
    assert_includes prompt, "De-duplicate"
    assert_includes prompt, "5-15 verbatim tags"
  end

  test "chunk prompt includes bundle context when provided" do
    @content_source.update!(generated_summary: nil, word_count: 15000)

    service = ContentSummarizer.new(@content_source, bundle_context: "SF housing policy")
    prompt = service.send(:build_chunk_prompt, "Test content", 1, 2)

    assert_includes prompt, "Context: This content relates to SF housing policy"
  end

  test "extract_text handles symbol keys" do
    service = ContentSummarizer.new(@content_source)
    response = { content: [{ text: "Test response" }] }

    result = service.send(:extract_text, response)
    assert_equal "Test response", result
  end

  test "extract_text handles string keys for backwards compatibility" do
    service = ContentSummarizer.new(@content_source)
    response = { "content" => [{ "text" => "Test response" }] }

    result = service.send(:extract_text, response)
    assert_equal "Test response", result
  end

  test "extract_text returns empty string when no content" do
    service = ContentSummarizer.new(@content_source)

    assert_equal "", service.send(:extract_text, {})
    assert_equal "", service.send(:extract_text, { content: [] })
    assert_equal "", service.send(:extract_text, { content: [{}] })
  end

  test "track_usage handles symbol keys" do
    service = ContentSummarizer.new(@content_source)
    response = { usage: { input_tokens: 100, output_tokens: 50 } }

    service.send(:track_usage, response)
    assert_equal 100, service.instance_variable_get(:@total_input_tokens)
    assert_equal 50, service.instance_variable_get(:@total_output_tokens)
  end

  test "track_usage handles string keys for backwards compatibility" do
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
end
