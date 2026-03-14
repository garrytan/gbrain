require "test_helper"

class GarryVoiceConcernTest < ActiveSupport::TestCase
  # Test class that includes the concern
  class VoiceTestService
    include GarryVoiceConcern
  end

  setup do
    @service = VoiceTestService.new
  end

  # --- BANNED_PHRASES constant ---

  test "BANNED_PHRASES is frozen array" do
    assert GarryVoiceConcern::BANNED_PHRASES.frozen?
    assert_kind_of Array, GarryVoiceConcern::BANNED_PHRASES
  end

  test "BANNED_PHRASES includes em dash" do
    assert_includes GarryVoiceConcern::BANNED_PHRASES, "\u2014"
  end

  test "BANNED_PHRASES includes common AI tells" do
    %w[here's\ the\ kicker here's\ the\ thing plot\ twist make\ no\ mistake].each do |phrase|
      assert_includes GarryVoiceConcern::BANNED_PHRASES, phrase, "Expected BANNED_PHRASES to include '#{phrase}'"
    end
  end

  # --- BANNED_VOCABULARY constant ---

  test "BANNED_VOCABULARY is frozen array" do
    assert GarryVoiceConcern::BANNED_VOCABULARY.frozen?
    assert_kind_of Array, GarryVoiceConcern::BANNED_VOCABULARY
  end

  test "BANNED_VOCABULARY includes AI tell words" do
    %w[delve crucial robust comprehensive furthermore moreover pivotal].each do |word|
      assert_includes GarryVoiceConcern::BANNED_VOCABULARY, word, "Expected BANNED_VOCABULARY to include '#{word}'"
    end
  end

  # --- detect_banned_phrases ---

  test "detect_banned_phrases returns empty for clean text" do
    assert_equal [], @service.detect_banned_phrases("Great article about housing policy in Oakland.")
  end

  test "detect_banned_phrases detects em dash" do
    violations = @service.detect_banned_phrases("Housing policy \u2014 it's complicated.")
    assert_includes violations, "\u2014"
  end

  test "detect_banned_phrases is case insensitive" do
    violations = @service.detect_banned_phrases("HERE'S THE KICKER: they voted no.")
    assert_includes violations, "here's the kicker"
  end

  test "detect_banned_phrases detects multiple violations" do
    text = "Here's the thing: plot twist, make no mistake about it."
    violations = @service.detect_banned_phrases(text)
    assert_includes violations, "here's the thing"
    assert_includes violations, "plot twist"
    assert_includes violations, "make no mistake"
    assert_equal 3, violations.size
  end

  test "detect_banned_phrases returns empty for nil" do
    assert_equal [], @service.detect_banned_phrases(nil)
  end

  test "detect_banned_phrases returns empty for blank string" do
    assert_equal [], @service.detect_banned_phrases("")
  end

  # --- default_voice_dna ---

  test "default_voice_dna returns non-empty string" do
    dna = @service.default_voice_dna
    assert_kind_of String, dna
    assert dna.length > 100
  end

  test "default_voice_dna contains core voice elements" do
    dna = @service.default_voice_dna
    assert_includes dna, "Core Energy"
    assert_includes dna, "Tonal Signature"
    assert_includes dna, "Rhythm"
    assert_includes dna, "What You Hate"
    assert_includes dna, "What You Do"
    assert_includes dna, "Phrases That Sound Like Garry"
  end

  # --- email_voice_section ---

  test "email_voice_section returns email-specific rules" do
    section = @service.email_voice_section
    assert_includes section, "Gmail"
    assert_includes section, "Em dashes"
    assert_includes section, "here's the kicker"
    assert_includes section, "self-corrections"
  end

  test "email_voice_section includes do and never do sections" do
    section = @service.email_voice_section
    assert_includes section, "Do this:"
    assert_includes section, "Never do this:"
  end

  # --- chat_voice_section ---

  test "chat_voice_section returns chat-specific rules" do
    section = @service.chat_voice_section
    assert_includes section, "Chat Voice"
    assert_includes section, "Profanity"
    assert_includes section, "embeds"
  end

  test "garry_vocabulary_rules returns vocabulary avoidance rules" do
    rules = @service.garry_vocabulary_rules
    assert_includes rules, "VOCABULARY"
    assert_includes rules, "Ethnic acronyms"
  end

  # --- default_voice_dna identity dimensions ---

  test "default_voice_dna contains 9 identity dimensions" do
    dna = @service.default_voice_dna
    assert_includes dna, "Political Identity"
    assert_includes dna, "Immigrant Family Thread"
    assert_includes dna, "Vulnerability Thread"
    assert_includes dna, "Contempt Hierarchy"
    assert_includes dna, "Builder Epistemology"
    assert_includes dna, "Operator Voice"
    assert_includes dna, "Wealth Posture"
    assert_includes dna, "Media Posture"
    assert_includes dna, "Invitation Underneath the Force"
  end

  test "default_voice_dna radical centrist positioning rejects Republican framing" do
    dna = @service.default_voice_dna
    assert_includes dna, "NOT a Republican"
    assert_includes dna, "Heritage Foundation"
  end

  # --- garry_closing_discipline ---

  test "garry_closing_discipline returns string containing CLOSING DISCIPLINE" do
    result = @service.garry_closing_discipline
    assert_kind_of String, result
    assert_includes result, "CLOSING DISCIPLINE"
    assert_includes result, "EVIDENCE-BACKED CONVICTION"
    assert_includes result, "NEVER end with a campaign URL"
  end
end
