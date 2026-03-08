# frozen_string_literal: true

require "test_helper"

class VoicePromptConcernTest < ActiveSupport::TestCase
  # Test harness that includes both concerns
  class TestBuilder
    include GarryVoiceConcern
    include VoicePromptConcern

    attr_accessor :outline

    def initialize(outline: nil)
      @outline = outline
    end

    # Required by VoicePromptConcern — PostPromptBuilder implements this
    def article_engine_instructions
      "fallback type-specific instructions"
    end
  end

  setup do
    @builder = TestBuilder.new
  end

  test "voice_source finds primary voice for Garry" do
    voice = @builder.voice_source
    assert_equal writing_voices(:garry_voice), voice
  end

  test "voice_source returns nil when DISABLE_WRITING_VOICES is set" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    assert_nil @builder.voice_source
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  test "resolved_voice_dna uses WritingVoice when available" do
    result = @builder.resolved_voice_dna
    assert_includes result, "How Garry Actually Sounds"
    assert_includes result, "Direct, high-momentum"
  end

  test "resolved_voice_dna falls back to GarryVoiceConcern when no voice" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_voice_dna
    # GarryVoiceConcern#voice_dna returns the hardcoded string
    assert_includes result, "How Garry Actually Sounds"
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  test "resolved_voice_guide uses WritingVoice when available" do
    writing_voices(:garry_voice).update_column(:voice_guide, "You're Garry Tan, tech founder and SF political activist.")
    builder = TestBuilder.new
    result = builder.resolved_voice_guide
    assert_includes result, "tech founder and SF political activist"
  end

  test "resolved_voice_guide falls back when voice has no voice_guide" do
    writing_voices(:garry_voice).update_column(:voice_guide, nil)
    result = @builder.resolved_voice_guide
    # Should fall back to garry_voice_guide
    assert_includes result, "Garry's Voice"
  end

  test "resolved_context_instructions always returns article_engine_instructions" do
    # V1 passthrough: even when a matching WritingContext slug exists,
    # we always use the hardcoded article_engine_instructions.
    @builder.outline = { article_type: "community_defense" }
    result = @builder.resolved_context_instructions
    assert_equal "fallback type-specific instructions", result
  end

  test "resolved_context_instructions returns article_engine_instructions for unknown slug" do
    @builder.outline = { article_type: "unknown_type" }
    result = @builder.resolved_context_instructions
    assert_equal "fallback type-specific instructions", result
  end

  test "resolved_banned_phrases merges universal and per-voice" do
    writing_voices(:garry_voice).update_column(:banned_phrases, ["custom banned phrase"])
    result = @builder.resolved_banned_phrases
    assert_includes result, "here's the kicker"  # from universal
    assert_includes result, "custom banned phrase"  # from voice
  end

  test "resolved_banned_phrases deduplicates" do
    writing_voices(:garry_voice).update_column(:banned_phrases, ["here's the kicker"])
    result = @builder.resolved_banned_phrases
    assert_equal 1, result.count("here's the kicker")
  end

  test "resolved_banned_vocabulary merges universal and per-voice" do
    writing_voices(:garry_voice).update_column(:banned_vocabulary, ["synergize"])
    result = @builder.resolved_banned_vocabulary
    assert_includes result, "delve"      # from universal
    assert_includes result, "synergize"  # from voice
  end

  # --- resolved_email_voice ---

  test "resolved_email_voice uses WritingVoice channel_voices when available" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "email" => "Sound like a real person typing quickly in Gmail." })
    builder = TestBuilder.new
    result = builder.resolved_email_voice
    assert_includes result, "Sound like a real person typing quickly in Gmail"
  end

  test "resolved_email_voice falls back when no voice" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_email_voice
    # Falls back to GarryVoiceConcern#email_voice_section
    assert_includes result, "## Voice"
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  test "resolved_email_voice falls back when channel_voices email is nil" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "email" => nil })
    builder = TestBuilder.new
    result = builder.resolved_email_voice
    # Falls back to GarryVoiceConcern#email_voice_section
    assert_includes result, "## Voice"
  end

  # --- resolved_chat_voice ---

  test "resolved_chat_voice uses WritingVoice channel_voices when available" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "chat" => "Keep responses tight. React to what the user said." })
    builder = TestBuilder.new
    result = builder.resolved_chat_voice
    assert_includes result, "Keep responses tight"
  end

  test "resolved_chat_voice falls back when no voice" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_chat_voice
    assert_includes result, "Chat Voice"
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  # --- resolved_vocabulary_rules ---

  test "resolved_vocabulary_rules uses WritingVoice when available" do
    writing_voices(:garry_voice).update_column(:vocabulary_rules, "Avoid ethnic acronyms. Use specific terms.")
    builder = TestBuilder.new
    result = builder.resolved_vocabulary_rules
    assert_includes result, "Avoid ethnic acronyms"
  end

  test "resolved_vocabulary_rules falls back when no voice" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_vocabulary_rules
    assert_includes result, "VOCABULARY"
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  # --- resolved_edge_case_guidance ---

  test "resolved_edge_case_guidance uses WritingVoice when available" do
    writing_voices(:garry_voice).update_column(:edge_case_guidance, "Look for the contrast or irony that makes it interesting.")
    builder = TestBuilder.new
    result = builder.resolved_edge_case_guidance
    assert_includes result, "contrast or irony"
  end

  test "resolved_edge_case_guidance falls back when no voice" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_edge_case_guidance
    assert_includes result, "NO Obvious Bold Claim"
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  # --- voice_source error handling ---

  test "voice_source rescues StatementInvalid and returns nil" do
    original = WritingVoice.method(:primary_for)
    WritingVoice.define_singleton_method(:primary_for) { |_| raise ActiveRecord::StatementInvalid, "table missing" }
    builder = TestBuilder.new
    assert_nil builder.voice_source
  ensure
    WritingVoice.define_singleton_method(:primary_for, original)
  end

  # --- nil memoization ---

  test "voice_source caches nil without re-querying DB" do
    call_count = 0
    original = WritingVoice.method(:primary_for)
    WritingVoice.define_singleton_method(:primary_for) { |user| call_count += 1; nil }
    builder = TestBuilder.new
    builder.voice_source
    builder.voice_source
    assert_equal 1, call_count, "primary_for should only be called once even when result is nil"
  ensure
    WritingVoice.define_singleton_method(:primary_for, original)
  end

  # --- NotImplementedError contract ---

  test "resolved_context_instructions raises NotImplementedError without article_engine_instructions" do
    bare_class = Class.new do
      include GarryVoiceConcern
      include VoicePromptConcern
    end
    builder = bare_class.new
    assert_raises(NotImplementedError) { builder.resolved_context_instructions }
  end

  # --- resolved_voice_dna empty fallback ---

  test "resolved_voice_dna falls back when voice_dna is empty hash" do
    writing_voices(:garry_voice).update_column(:voice_dna, {})
    builder = TestBuilder.new
    result = builder.resolved_voice_dna
    # VoiceDnaRenderer.render({}) returns "", so .presence triggers fallback
    assert_includes result, "How Garry Actually Sounds"
  end
end
