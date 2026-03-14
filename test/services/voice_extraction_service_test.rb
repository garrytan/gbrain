# frozen_string_literal: true

require "test_helper"

class VoiceExtractionServiceTest < ActiveSupport::TestCase
  setup do
    @voice = writing_voices(:extracting_voice)
  end

  test "populates voice_dna with correct keys" do
    extraction_result = full_extraction_result
    stub_llm_response(extraction_result)

    VoiceExtractionService.new(@voice).extract!
    @voice.reload

    assert_equal "TestAuthor", @voice.voice_dna["author_name"]
    assert_equal "Direct and urgent", @voice.voice_dna["core_energy"]
    assert_equal "Punchy and direct", @voice.voice_dna["tonal_signature"]
    assert_equal "Short bursts mixed with longer runs", @voice.voice_dna["rhythm"]
    assert_kind_of Array, @voice.voice_dna["hates"]
    assert_kind_of Array, @voice.voice_dna["does"]
    assert_kind_of Array, @voice.voice_dna["signature_phrases"]
    assert_kind_of Array, @voice.voice_dna["anti_patterns"]
  end

  test "populates channel_voices from email_voice, chat_voice, and x_thread_voice" do
    extraction_result = full_extraction_result
    stub_llm_response(extraction_result)

    VoiceExtractionService.new(@voice).extract!
    @voice.reload

    assert_equal "Sound like a real person typing quickly", @voice.channel_voices["email"]
    assert_equal "Keep it tight. React fast.", @voice.channel_voices["chat"]
    assert_equal "Punchy, opinionated, founder energy.", @voice.channel_voices["x_thread"]
  end

  test "sets all text fields" do
    extraction_result = full_extraction_result
    stub_llm_response(extraction_result)

    VoiceExtractionService.new(@voice).extract!
    @voice.reload

    assert_equal "Detailed guide for writing", @voice.voice_dna["writing_guide"]
    assert_equal "Avoid jargon", @voice.vocabulary_rules
    assert_equal "Handle weak sources by finding contrast", @voice.edge_case_guidance
    assert_equal ["never say this"], @voice.banned_phrases
    assert_equal ["synergize"], @voice.banned_vocabulary
  end

  test "sets status to draft after extraction" do
    stub_llm_response(full_extraction_result)

    VoiceExtractionService.new(@voice).extract!
    @voice.reload

    assert_equal "draft", @voice.status
  end

  test "raises ExtractionError when no analyzed sources" do
    # Create a voice with an empty bundle (no analyzed sources)
    voice = writing_voices(:draft_voice)
    bundle = ContentBundle.create!(bundle_type: :voice_extraction)
    voice.update!(extraction_bundle: bundle)

    assert_raises(VoiceExtractionService::ExtractionError) do
      VoiceExtractionService.new(voice).extract!
    end
  end

  test "raises ExtractionError when no extraction bundle" do
    voice = writing_voices(:draft_voice)

    assert_raises(VoiceExtractionService::ExtractionError) do
      VoiceExtractionService.new(voice).extract!
    end
  end

  test "raises ExtractionError on malformed tool output" do
    # Missing required keys
    incomplete_result = { "author_name" => "Test" }
    stub_llm_response(incomplete_result)

    assert_raises(VoiceExtractionService::ExtractionError) do
      VoiceExtractionService.new(@voice).extract!
    end
  end

  private

  def full_extraction_result
    {
      "author_name" => "TestAuthor",
      "core_energy" => "Direct and urgent",
      "tonal_signature" => "Punchy and direct",
      "rhythm" => "Short bursts mixed with longer runs",
      "hates" => ["hedging", "jargon"],
      "does" => ["leads with the point", "uses data"],
      "signature_phrases" => ["here's the deal", "follow the incentives"],
      "anti_patterns" => ["corporate speak", "academic hedging"],
      "voice_guide" => "Detailed guide for writing",
      "vocabulary_rules" => "Avoid jargon",
      "edge_case_guidance" => "Handle weak sources by finding contrast",
      "banned_phrases" => ["never say this"],
      "banned_vocabulary" => ["synergize"],
      "email_voice" => "Sound like a real person typing quickly",
      "chat_voice" => "Keep it tight. React fast.",
      "x_thread_voice" => "Punchy, opinionated, founder energy."
    }
  end

  def stub_llm_response(result)
    mock_response = {
      tool_use: [{ input: result }]
    }

    llm = mock
    llm.expects(:chat).returns(mock_response)
    LlmClient.stubs(:new).returns(llm)
  end
end
