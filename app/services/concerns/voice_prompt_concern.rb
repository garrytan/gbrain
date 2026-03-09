# frozen_string_literal: true

# Encapsulates voice + context resolution for all prompt builders.
# Falls back to GarryVoiceConcern when no WritingVoice is found.
#
# Including classes MUST also include GarryVoiceConcern (for fallback methods)
# and implement `resolve_author` returning a User or nil.
# Optionally implement `resolve_post` returning a Post or nil for per-post overrides.
#
# ┌──────────────────────────────────────────────────────┐
# │  Voice resolution flow                                │
# │                                                       │
# │  resolve_post() → Post (optional, nil by default)     │
# │    └► post.writing_voice (if set and active)          │
# │       ├── active → use it                             │
# │       └── archived/nil → fall through ↓               │
# │                                                       │
# │  resolve_author() → User                              │
# │    └► WritingVoice.primary_for(user)                  │
# │       ├── found → use WritingVoice fields             │
# │       └── nil   → fall back to GarryVoiceConcern      │
# │                                                       │
# │  Feature flag: DISABLE_WRITING_VOICES=1               │
# │    Forces GarryVoiceConcern fallback always            │
# │                                                       │
# │  Context resolution flow                              │
# │                                                       │
# │  resolve_post() → Post                                │
# │    └► post.writing_context (if set) → use it          │
# │       └── nil → fall through ↓                        │
# │                                                       │
# │  resolved_context_instructions(article_type:)         │
# │    → WritingContext for user + slug (user-scoped)      │
# │    → WritingContext global + slug (global fallback)    │
# │    → article_engine_instructions (final fallback)     │
# │                                                       │
# │  Feature flag: DISABLE_WRITING_CONTEXTS=1             │
# │    Forces article_engine_instructions always           │
# └──────────────────────────────────────────────────────┘
module VoicePromptConcern
  extend ActiveSupport::Concern

  def voice_source
    return nil if ENV["DISABLE_WRITING_VOICES"] == "1"
    return @voice_source if defined?(@voice_source)

    @voice_source = resolve_voice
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

  def resolved_context_instructions(article_type: nil)
    return article_engine_instructions if ENV["DISABLE_WRITING_CONTEXTS"] == "1"

    # 1. Per-post override: explicit writing_context on the post (wins even when article_type is nil)
    post = resolve_post
    if post&.writing_context_id
      override = post.writing_context
      if override
        instructions = override.context_instructions.presence || article_engine_instructions
        Rails.logger.info "[VoicePromptConcern] context=#{override.slug} (post override WritingContext##{override.id})"
        return instructions
      end
    end

    # 2. Slug-based lookup (needs article_type)
    return article_engine_instructions if article_type.blank?

    context = find_writing_context(article_type)
    if context
      Rails.logger.info "[VoicePromptConcern] context=#{context.slug} (#{context.global? ? 'global' : 'user'})"
      context.context_instructions.presence || article_engine_instructions
    else
      article_engine_instructions
    end
  rescue ActiveRecord::ConnectionTimeoutError, ActiveRecord::StatementInvalid => e
    Rails.logger.warn "[VoicePromptConcern] WritingContext DB error, falling back: #{e.class}"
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

  def resolve_voice
    # 1. Per-post override: explicit writing_voice on the post
    post = resolve_post
    if post&.writing_voice_id
      override = post.writing_voice
      if override&.active?
        Rails.logger.info "[VoicePromptConcern] author=#{post.author_id} voice=WritingVoice##{override.id} (post override)"
        return override
      end
      Rails.logger.info "[VoicePromptConcern] post override WritingVoice##{post.writing_voice_id} not active, falling through"
    end

    # 2. Author's primary voice
    author = resolve_author
    voice = WritingVoice.primary_for(author)
    source_label = voice ? "WritingVoice##{voice.id} (primary)" : "fallback"
    Rails.logger.info "[VoicePromptConcern] author=#{author&.id} voice=#{source_label}"
    voice
  rescue ActiveRecord::ConnectionTimeoutError, ActiveRecord::StatementInvalid => e
    Rails.logger.warn "[VoicePromptConcern] DB error, falling back: #{e.class} #{e.message}"
    nil
  end

  # Including classes MUST implement this to use resolved_context_instructions.
  def article_engine_instructions
    raise NotImplementedError, "#{self.class} must implement article_engine_instructions"
  end

  # User-scoped → global fallback for WritingContext lookup.
  def find_writing_context(article_type)
    author = resolve_author
    # User-scoped first
    if author
      ctx = WritingContext.find_by(user: author, slug: article_type)
      return ctx if ctx
    end
    # Global fallback
    WritingContext.find_by(is_global: true, slug: article_type)
  end

  # Subclasses implement this. Returns the User who is the author.
  # Default: look up Garry's user record (the only author in V1).
  def resolve_author
    User.find_by(email_address: User::GARRY_TAN_EMAIL)
  end

  # Subclasses override to return a Post for per-post voice/context overrides.
  # Default: nil (no post-level override — uses author's primary voice).
  def resolve_post
    nil
  end
end
