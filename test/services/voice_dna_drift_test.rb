# frozen_string_literal: true

require "test_helper"

# Catches divergence between the seeded WritingVoice (garry_voice fixture)
# and the hardcoded GarryVoiceConcern. If someone updates GarryVoiceConcern
# without updating the seed, this test fails.
#
# Structural + anchor comparison (review decision 9A):
# - All required keys present and non-empty
# - Array counts match between fixture and GarryVoiceConcern
# - Key anchor strings appear in rendered output
# - NOT full string comparison (too brittle) — voice parity eval handles quality
class VoiceDnaDriftTest < ActiveSupport::TestCase
  setup do
    @voice = writing_voices(:garry_voice)
    @concern = Object.new.extend(GarryVoiceConcern)
    @rendered = VoiceDnaRenderer.render(@voice.voice_dna)
    @garry_dna = @concern.default_voice_dna
  end

  test "voice_dna has all required keys present and non-empty" do
    required_keys = %w[author_name core_energy tonal_signature rhythm hates does signature_phrases anti_patterns]

    required_keys.each do |key|
      value = @voice.voice_dna[key]
      assert value.present?, "voice_dna[#{key}] is blank — update writing_voices.yml fixture"
    end
  end

  test "array fields have same count as GarryVoiceConcern" do
    {
      "hates" => "What You Hate",
      "does" => "What You Do",
      "signature_phrases" => "Phrases That Sound Like Garry",
      "anti_patterns" => "What NOT To Sound Like"
    }.each do |field, heading|
      garry_count = count_list_items(@garry_dna, heading)
      fixture_count = Array.wrap(@voice.voice_dna[field]).length

      assert_equal garry_count, fixture_count,
        "#{field} count mismatch: GarryVoiceConcern has #{garry_count}, fixture has #{fixture_count} — update writing_voices.yml"
    end
  end

  test "author_name matches" do
    assert_equal "Garry", @voice.voice_dna["author_name"],
      "author_name should be 'Garry' — update writing_voices.yml"
  end

  test "rendered output contains anchor phrases from GarryVoiceConcern" do
    anchors = [
      "How Garry Actually Sounds",
      "Core Energy",
      "Tonal Signature",
      "Look, here's the deal"
    ]

    anchors.each do |anchor|
      assert_includes @rendered, anchor,
        "Rendered voice_dna missing anchor '#{anchor}' — fixture voice_dna has drifted from GarryVoiceConcern"
    end
  end

  private

  # Count list items under a heading in the voice_dna markdown text.
  # Handles the "**Heading**:" format used in GarryVoiceConcern#voice_dna.
  def count_list_items(text, heading)
    in_section = false
    count = 0
    text.each_line do |line|
      if line.include?("**#{heading}")
        in_section = true
        next
      end
      if in_section
        if line.strip.start_with?("- ")
          count += 1
        elsif line.strip.start_with?("**") && count > 0
          break # Hit next section
        end
      end
    end
    count
  end
end
