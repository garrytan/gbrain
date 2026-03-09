# frozen_string_literal: true

require "test_helper"

class WritingSampleAnalyzerServiceTest < ActiveSupport::TestCase
  setup do
    @source = content_sources(:writing_sample_text)
    # Clear any existing analysis so tests start fresh
    @source.update!(metadata: {})
  end

  test "stores analysis in metadata" do
    analysis_result = {
      "sentence_patterns" => "Short declarative punches",
      "vocabulary_register" => "Conversational",
      "emotional_tone" => "Urgent",
      "overall_energy" => "High-momentum"
    }

    mock_response = {
      tool_use: [{ input: analysis_result }]
    }

    llm = mock
    llm.expects(:chat).returns(mock_response)
    LlmClient.stubs(:new).returns(llm)

    WritingSampleAnalyzerService.new(@source).analyze!
    @source.reload

    assert_equal analysis_result, @source.metadata["voice_analysis"]
  end

  test "skips if already analyzed (idempotent)" do
    @source.update!(metadata: { "voice_analysis" => { "overall_energy" => "already done" } })

    # Service initializes LlmClient in constructor, but should not call chat
    llm = mock
    llm.expects(:chat).never
    LlmClient.stubs(:new).returns(llm)

    WritingSampleAnalyzerService.new(@source).analyze!
  end

  test "raises AnalysisError on blank raw_content" do
    @source.update_column(:raw_content, nil)

    assert_raises(WritingSampleAnalyzerService::AnalysisError) do
      WritingSampleAnalyzerService.new(@source).analyze!
    end
  end

  test "raises AnalysisError on malformed tool output (missing keys)" do
    mock_response = {
      tool_use: [{ input: { "sentence_patterns" => "ok" } }]
    }

    llm = mock
    llm.expects(:chat).returns(mock_response)
    LlmClient.stubs(:new).returns(llm)

    assert_raises(WritingSampleAnalyzerService::AnalysisError) do
      WritingSampleAnalyzerService.new(@source).analyze!
    end
  end

  test "raises AnalysisError when no tool output" do
    mock_response = { tool_use: nil }

    llm = mock
    llm.expects(:chat).returns(mock_response)
    LlmClient.stubs(:new).returns(llm)

    assert_raises(WritingSampleAnalyzerService::AnalysisError) do
      WritingSampleAnalyzerService.new(@source).analyze!
    end
  end
end
