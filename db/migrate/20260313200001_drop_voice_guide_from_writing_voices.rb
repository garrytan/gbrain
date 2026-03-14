# frozen_string_literal: true

# Drop voice_guide column — all voice content now lives in voice_dna JSONB.
# VoiceExtractionService saves extracted guides as voice_dna["writing_guide"].
# VoiceLabService uses VoiceDnaRenderer (which renders all keys).
# Odo Workbench form renders voice_dna keys dynamically.
class DropVoiceGuideFromWritingVoices < ActiveRecord::Migration[8.0]
  def up
    remove_column :writing_voices, :voice_guide
  end

  def down
    add_column :writing_voices, :voice_guide, :text
  end
end
