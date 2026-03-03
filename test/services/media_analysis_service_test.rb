require "test_helper"

class MediaAnalysisServiceTest < ActiveSupport::TestCase
  setup do
    @source = ContentSource.create!(
      source_type: :youtube_video,
      source_url: "https://youtube.com/watch?v=analysis_test",
      title: "City Council Meeting — Housing Policy",
      crawl_status: :crawl_complete,
      metadata: { "channel" => "City Hall TV", "duration_seconds" => 3600 }
    )

    @media = @source.content_media.create!(
      media_type: :youtube,
      processing_status: :complete,
      extracted_text: "Council member Smith proposed a $5 million allocation for affordable housing. " \
        "Smith said 'We cannot let another year go by without addressing the housing crisis.' " \
        "The vote passed 7-2 with members Johnson and Garcia dissenting."
    )
  end

  test "analyze! parses valid JSON response" do
    valid_json = {
      "summary" => "City council approved $5M for affordable housing.",
      "key_beats" => [{ "beat" => "Council approved housing allocation", "speaker" => "Smith" }],
      "statistics" => [{ "stat" => "$5 million", "context" => "affordable housing allocation" }],
      "sources_mentioned" => [{ "name" => "Smith", "role" => "Council member" }],
      "direct_quotes" => [{ "quote" => "We cannot let another year go by", "speaker" => "Smith" }],
      "story_angles" => [{ "angle" => "Housing funding battle", "why" => "Split vote" }],
      "notable_claims" => [{ "claim" => "$5M needed for housing", "speaker" => "Smith", "verifiable" => true }]
    }.to_json

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: valid_json })

    result = MediaAnalysisService.analyze!(@media)

    assert_equal "City council approved $5M for affordable housing.", result["summary"]
    assert_equal 1, result["key_beats"].length
    assert @media.reload.analysis_completed?
    assert_not_nil @media.analysis_data
  end

  test "analyze! handles markdown-wrapped JSON" do
    wrapped_json = "```json\n{\"summary\": \"Test summary\", \"key_beats\": []}\n```"

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: wrapped_json })

    result = MediaAnalysisService.analyze!(@media)

    assert_equal "Test summary", result["summary"]
    assert @media.reload.analysis_completed?
  end

  test "analyze! handles malformed JSON with regex fallback" do
    # Prefix text before JSON
    bad_response = "Here is my analysis:\n{\"summary\": \"Extracted summary\", \"key_beats\": []}"

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: bad_response })

    result = MediaAnalysisService.analyze!(@media)

    assert_equal "Extracted summary", result["summary"]
  end

  test "analyze! stores error on completely unparseable response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "This is not JSON at all" })

    result = MediaAnalysisService.analyze!(@media)

    assert_equal "parse_failed", result["error"]
    assert @media.reload.analysis_completed?
  end

  test "analyze! stores error on empty response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "" })

    result = MediaAnalysisService.analyze!(@media)

    assert_equal "empty_response", result["error"]
  end

  test "analyze! skips when no text content" do
    empty_media = @source.content_media.create!(
      media_type: :photo,
      processing_status: :complete
    )

    result = MediaAnalysisService.analyze!(empty_media)

    assert_nil result
    assert_not empty_media.reload.analysis_completed?
  end

  test "analyze! sets analysis_completed_at on success" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"summary": "Test", "key_beats": []}'
    })

    assert_nil @media.analysis_completed_at

    MediaAnalysisService.analyze!(@media)

    assert_not_nil @media.reload.analysis_completed_at
  end

  test "analyze! includes research_instructions in prompt" do
    @media.update!(research_instructions: "Look for campaign finance connections")

    prompt_checked = false
    AnthropicAdapter.any_instance.stubs(:chat).with { |kwargs|
      user_msg = kwargs[:messages].first[:content]
      prompt_checked = user_msg.include?("campaign finance connections")
      true
    }.returns({ content: '{"summary": "Test", "key_beats": []}' })

    MediaAnalysisService.analyze!(@media)

    assert prompt_checked, "Prompt should include research_instructions"
  end

  test "analyze! re-raises timeout errors" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(Faraday::TimeoutError)

    assert_raises(Faraday::TimeoutError) do
      MediaAnalysisService.analyze!(@media)
    end
  end

  test "analyze! re-raises rate limit errors" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(Faraday::TooManyRequestsError)

    assert_raises(Faraday::TooManyRequestsError) do
      MediaAnalysisService.analyze!(@media)
    end
  end

  test "analyze! handles Anthropic client errors gracefully" do
    AnthropicAdapter.any_instance.stubs(:chat).raises(
      Faraday::ClientError.new("context_length_exceeded")
    )

    # Should not raise — stores error in metadata
    result = MediaAnalysisService.analyze!(@media)

    assert_nil result
    assert_equal "api_error", @media.reload.analysis_data["error"]
  end

  test "analyze! works with visual_description only" do
    visual_only = @source.content_media.create!(
      media_type: :photo,
      processing_status: :complete,
      visual_description: "A photo showing a protest outside city hall with signs about housing costs"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: '{"summary": "Protest about housing", "key_beats": [], "story_angles": []}'
    })

    result = MediaAnalysisService.analyze!(visual_only)

    assert_equal "Protest about housing", result["summary"]
    assert visual_only.reload.analysis_completed?
  end
end
