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
# │  @voice_override_id (UI dropdown, priority 0)         │
# │    └► WritingVoice.active.find_by(id:)               │
# │       ├── found → use it                             │
# │       └── nil   → fall through ↓                     │
# │                                                       │
# │  resolve_post() → Post (optional, nil by default)     │
# │    └► post.writing_voice (if set and active)          │
# │       ├── active → use it                             │
# │       └── archived/nil → fall through ↓               │
# │                                                       │
# │  resolve_author() → User                              │
# │    └► WritingVoice.primary_for(user)                  │
# │       ├── found → VoiceDnaRenderer renders all keys  │
# │       └── nil   → default_voice_dna (concern fallback)│
# │                                                       │
# │  Key method: voice_dna                                │
# │    DB voice_dna JSONB → VoiceDnaRenderer → prose      │
# │    Fallback: GarryVoiceConcern#default_voice_dna      │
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
# │    → nil (DB is single source of truth, no fallback)   │
# │                                                       │
# │  Feature flag: DISABLE_WRITING_CONTEXTS=1             │
# │    Returns nil (voice DNA only, no context section)    │
# └──────────────────────────────────────────────────────┘
module VoicePromptConcern
  extend ActiveSupport::Concern

  def voice_source
    return nil if ENV["DISABLE_WRITING_VOICES"] == "1"
    return @voice_source if defined?(@voice_source)

    @voice_source = resolve_voice
  end

  def voice_dna
    return default_voice_dna unless voice_source
    rendered = VoiceDnaRenderer.render(voice_source.voice_dna)
    rendered.presence || default_voice_dna
  end

  # Returns {} when no voice configured — intentional. Schema is DB-only (v1.23.0.0).
  # Callers (post_research_service) use this as LLM tool schema; {} omits the voice analysis tool.
  def resolved_voice_trait_schema
    return {} unless voice_source
    voice_source.voice_trait_schema.presence || {}
  end

  def resolved_context_instructions(article_type: nil, vars: {})
    instructions = resolve_raw_context_instructions(article_type: article_type)
    vars.present? ? interpolate_template(instructions, vars) : instructions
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

  def resolved_x_thread_voice
    return nil unless voice_source
    voice_source.channel_voices&.dig("x_thread").presence
  end

  def resolved_vocabulary_rules
    return garry_vocabulary_rules unless voice_source
    voice_source.vocabulary_rules.presence || garry_vocabulary_rules
  end

  def resolved_closing_discipline
    return garry_closing_discipline unless voice_source
    voice_source.channel_voices&.dig("closing").presence || garry_closing_discipline
  end

  def resolved_edge_case_guidance
    return garry_voice_edge_case_guidance unless voice_source
    voice_source.edge_case_guidance.presence || garry_voice_edge_case_guidance
  end

  private

  def resolve_voice
    # 0a. Explicit override (from x_thread.writing_voice_id or digest_run, set by UI dropdown)
    if @voice_override_id
      voice = WritingVoice.active.find_by(id: @voice_override_id)
      if voice
        Rails.logger.info "[VoicePromptConcern] author=#{resolve_author&.id} voice=WritingVoice##{voice.id} (explicit override)"
        return voice
      end
      Rails.logger.info "[VoicePromptConcern] override voice_id=#{@voice_override_id} not found/active, falling through"
    end

    # 0b. Lab/eval override: force a specific WritingVoice via env var.
    # Used by VoiceEvalJob (subprocess via bin/test-lane) to test any voice.
    # In-process overrides use define_singleton_method(:voice_source) instead.
    if ENV["WRITING_VOICE_ID"].present?
      override = WritingVoice.find_by(id: ENV["WRITING_VOICE_ID"])
      if override
        Rails.logger.info "[VoicePromptConcern] voice=WritingVoice##{override.id} (WRITING_VOICE_ID override)"
        return override
      end
    end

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

  def resolve_raw_context_instructions(article_type: nil)
    # Feature flag: skip DB lookup entirely. Falls back to default_context_instructions
    # which returns nil for PostPromptBuilder (DB is single source of truth for posts)
    # but returns real content for DigestPromptBuilder, XThreadPromptBuilder, etc.
    return default_context_instructions if ENV["DISABLE_WRITING_CONTEXTS"] == "1"

    # 1. Per-post override: explicit writing_context on the post (wins even when article_type is nil)
    post = resolve_post
    if post&.writing_context_id
      override = post.writing_context
      if override
        instructions = override.context_instructions.presence || default_context_instructions
        Rails.logger.info "[VoicePromptConcern] context=#{override.slug} (post override WritingContext##{override.id})"
        return instructions
      end
    end

    # 2. Slug-based lookup (needs article_type)
    return default_context_instructions if article_type.blank?

    context = find_writing_context(article_type)
    if context
      Rails.logger.info "[VoicePromptConcern] context=#{context.slug} (#{context.global? ? 'global' : 'user'})"
      context.context_instructions.presence || default_context_instructions
    else
      if article_type.present?
        Rails.logger.warn "[VoicePromptConcern] No WritingContext found for article_type=#{article_type}. " \
                          "DB may be missing this context. Voice DNA will carry the load."
      end
      default_context_instructions
    end
  rescue ActiveRecord::ConnectionTimeoutError, ActiveRecord::StatementInvalid => e
    Rails.logger.warn "[VoicePromptConcern] WritingContext DB error: #{e.class}"
    default_context_instructions
  end

  # Interpolate {{key}} placeholders in template text. Unmatched keys stay as-is.
  def interpolate_template(text, vars)
    text.gsub(/\{\{(\w+)\}\}/) do
      key = $1
      vars[key.to_sym]&.to_s || vars[key]&.to_s || "{{#{key}}}"
    end
  end

  # Legacy: previously required by including classes as a hardcoded fallback.
  # Now returns nil — DB is the single source of truth for context instructions.
  # Kept for backward compatibility with services that still define it (x_thread, digest).
  def default_context_instructions
    nil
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
