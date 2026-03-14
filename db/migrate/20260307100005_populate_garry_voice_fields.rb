# frozen_string_literal: true

# Populates all WritingVoice fields from GarryVoiceConcern.
# The initial seed (20260307100004) only set voice_dna (8 keys).
# This migration fills: edge_case_guidance, voice_trait_schema,
# channel_voices, vocabulary_rules, banned_phrases, banned_vocabulary.
# voice_guide set to "" — content merged into voice_dna (20260313200000), column dropped (20260313200001).
#
# NOTE: voice_trait_schema was originally populated from GarryVoiceConcern#sounds_like_garry_schema
# (deleted in favor of DB-only schema). Set to {} here — migration 20260313100000 populates
# the full 17-trait schema immediately after.
class PopulateGarryVoiceFields < ActiveRecord::Migration[8.1]
  class VoiceHelper
    include GarryVoiceConcern
  end

  def up
    garry = User.find_by(email_address: "garry@garryslist.org")
    return unless garry

    voice = WritingVoice.find_by(user: garry, name: "Garry's Voice")
    return unless voice

    helper = VoiceHelper.new
    voice.update!(
      voice_guide: "", # was helper.garry_voice_guide — method deleted; value merged into voice_dna then column dropped
      edge_case_guidance: helper.garry_voice_edge_case_guidance,
      voice_trait_schema: {},
      channel_voices: {
        "email" => helper.email_voice_section,
        "chat" => helper.chat_voice_section
      },
      vocabulary_rules: helper.garry_vocabulary_rules,
      banned_phrases: GarryVoiceConcern::BANNED_PHRASES.dup,
      banned_vocabulary: GarryVoiceConcern::BANNED_VOCABULARY.dup
    )
  end

  def down
    # Intentionally empty — original seed (20260307100004) already has voice_dna
  end
end
