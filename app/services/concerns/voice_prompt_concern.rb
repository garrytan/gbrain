# frozen_string_literal: true

# Encapsulates voice + context resolution for all prompt builders.
# Falls back to GarryVoiceConcern when no WritingVoice is found.
#
# Including classes MUST also include GarryVoiceConcern (for fallback methods)
# and implement `resolve_author` returning a User or nil.
#
# ┌──────────────────────────────────────────────────────┐
# │  Resolution flow                                      │
# │                                                       │
# │  resolve_author() → User                              │
# │    └► WritingVoice.primary_for(user)                  │
# │       ├── found → use WritingVoice fields             │
# │       └── nil   → fall back to GarryVoiceConcern      │
# │                                                       │
# │  Feature flag: DISABLE_WRITING_VOICES=1               │
# │    Forces GarryVoiceConcern fallback always            │
# └──────────────────────────────────────────────────────┘
module VoicePromptConcern
  extend ActiveSupport::Concern

  def voice_source
    return nil if ENV["DISABLE_WRITING_VOICES"] == "1"
    return @voice_source if defined?(@voice_source)

    @voice_source = begin
      author = resolve_author
      voice = WritingVoice.primary_for(author)
      Rails.logger.info "[VoicePromptConcern] Using WritingVoice##{voice.id} for user##{author&.id}" if voice
      voice
    rescue ActiveRecord::ConnectionTimeoutError, ActiveRecord::StatementInvalid => e
      Rails.logger.warn "[VoicePromptConcern] DB error, falling back: #{e.class} #{e.message}"
      nil
    end
  end

  def resolved_voice_dna
    return voice_dna unless voice_source
    rendered = VoiceDnaRenderer.render(voice_source.voice_dna)
    rendered.presence || voice_dna
  end

  def resolved_voice_guide(article_type: nil)
    return garry_voice_guide(article_type: article_type) unless voice_source
    voice_source.voice_guide.presence || garry_voice_guide(article_type: article_type)
  end

  def resolved_voice_trait_schema
    return sounds_like_garry_schema unless voice_source
    voice_source.voice_trait_schema.presence || sounds_like_garry_schema
  end

  def resolved_context_instructions
    # V1: Always use hardcoded article_engine_instructions.
    # WritingContext override deferred to V2 (requires per-user customization
    # + eval validation of WritingContext content quality).
    article_engine_instructions
  end

  def resolved_banned_phrases
    base = GarryVoiceConcern::BANNED_PHRASES
    extra = voice_source&.banned_phrases || []
    (base + extra).uniq
  end

  def resolved_banned_vocabulary
    base = GarryVoiceConcern::BANNED_VOCABULARY
    extra = voice_source&.banned_vocabulary || []
    (base + extra).uniq
  end

  def resolved_email_voice
    return email_voice_section unless voice_source
    voice_source.channel_voices&.dig("email").presence || email_voice_section
  end

  def resolved_chat_voice
    return chat_voice_section unless voice_source
    voice_source.channel_voices&.dig("chat").presence || chat_voice_section
  end

  def resolved_vocabulary_rules
    return garry_vocabulary_rules unless voice_source
    voice_source.vocabulary_rules.presence || garry_vocabulary_rules
  end

  def resolved_edge_case_guidance
    return garry_voice_edge_case_guidance unless voice_source
    voice_source.edge_case_guidance.presence || garry_voice_edge_case_guidance
  end

  private

  # Including classes MUST implement this to use resolved_context_instructions.
  def article_engine_instructions
    raise NotImplementedError, "#{self.class} must implement article_engine_instructions"
  end

  # Subclasses implement this. Returns the User who is the author.
  # Default: look up Garry's user record (the only author in V1).
  def resolve_author
    User.find_by(email_address: User::GARRY_TAN_EMAIL)
  end
end
