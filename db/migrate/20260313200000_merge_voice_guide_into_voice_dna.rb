# frozen_string_literal: true

# Merge unique voice_guide content into voice_dna JSONB.
# voice_guide had two things voice_dna didn't: example sentence structures and a voice checklist.
# After this migration, voice_dna is the single source of voice identity.
class MergeVoiceGuideIntoVoiceDna < ActiveRecord::Migration[8.0]
  def up
    garry = User.find_by(email_address: "garry@garryslist.org")
    return unless garry

    voice = WritingVoice.find_by(user: garry, name: "Garry's Voice")
    return unless voice

    dna = voice.voice_dna || {}

    # Only add if not already present (idempotent)
    unless dna.key?("example_structures")
      dna["example_structures"] = [
        "Bold claim + evidence + implication: \"Self-driving cars were born in San Francisco... But some San Francisco politicians hate technology so much they're literally willing to make up statistics, lying to the public to justify banning them.\"",
        "Criticism that ends with action: \"This is proof positive for all builders out there. Even if you succeed at the near impossible... First they ignore you, then they laugh at you, then they fight you, and then you win.\"",
        "Personal stake + specific action: \"I was the first donor to the Chesa Boudin District Attorney recall... I'm donating $50,000 to their PAC focused on unseating Dean Preston.\"",
        "Vision statement (for closings): \"San Francisco will be San Francisco. We will bring technology, progress, and abundance to the center of this beautiful city and along the way, create prosperity for every citizen.\""
      ]
    end

    unless dna.key?("voice_checklist")
      dna["voice_checklist"] = [
        "Did I name specific people, not 'officials' or 'critics'?",
        "Does the opening use a sounds_like_garry element?",
        "Does the closing have a path to action, not just criticism?",
        "Would Garry actually say this, or does it sound like a press release?"
      ]
    end

    voice.update!(voice_dna: dna)
    Rails.logger.info "[Migration] Merged voice_guide content into voice_dna for WritingVoice##{voice.id}"
  end

  def down
    garry = User.find_by(email_address: "garry@garryslist.org")
    return unless garry

    voice = WritingVoice.find_by(user: garry, name: "Garry's Voice")
    return unless voice

    dna = voice.voice_dna || {}
    dna.delete("example_structures")
    dna.delete("voice_checklist")
    voice.update!(voice_dna: dna)
  end
end
