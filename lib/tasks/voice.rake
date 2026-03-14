# frozen_string_literal: true

namespace :voice do
  desc "Verify DB voice_dna has all expected keys for Garry's voice"
  task parity_check: :environment do
    garry = User.find_by(email_address: "garry@garryslist.org")
    abort "No Garry user found" unless garry
    voice = WritingVoice.find_by(user: garry, name: "Garry's Voice")
    abort "No WritingVoice found" unless voice

    expected_keys = %w[
      author_name core_energy tonal_signature rhythm hates does
      signature_phrases anti_patterns political_identity
      immigrant_family_thread vulnerability_thread contempt_hierarchy
      builder_epistemology operator_voice wealth_posture media_posture
      invitation_underneath_force example_structures voice_checklist
    ]

    dna_keys = voice.voice_dna&.keys || []
    missing = expected_keys - dna_keys
    if missing.empty?
      puts "voice_dna has all #{expected_keys.size} keys"
    else
      puts "voice_dna is MISSING #{missing.size} keys:"
      missing.each { |k| puts "   - #{k}" }
      exit 1
    end

    rendered = VoiceDnaRenderer.render(voice.voice_dna)
    if rendered.length > 500
      puts "VoiceDnaRenderer output: #{rendered.length} chars"
    else
      puts "VoiceDnaRenderer output too short: #{rendered.length} chars"
      exit 1
    end
  end
end
