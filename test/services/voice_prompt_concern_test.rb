# frozen_string_literal: true

require "test_helper"

class VoicePromptConcernTest < ActiveSupport::TestCase
  # Test harness that includes both concerns
  class TestBuilder
    include GarryVoiceConcern
    include VoicePromptConcern

    attr_accessor :outline, :post

    def initialize(outline: nil, post: nil)
      @outline = outline
      @post = post
    end

    # Required by VoicePromptConcern — PostPromptBuilder implements this
    def default_context_instructions
      "fallback type-specific instructions"
    end

    def resolve_post
      @post
    end

    def resolve_author
      @post&.author || User.find_by(email_address: User::GARRY_TAN_EMAIL)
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

  test "WRITING_VOICE_ID overrides resolve_voice" do
    voice = writing_voices(:garry_voice)
    ENV["WRITING_VOICE_ID"] = voice.id.to_s
    builder = TestBuilder.new
    assert_equal voice, builder.voice_source
  ensure
    ENV.delete("WRITING_VOICE_ID")
  end

  test "WRITING_VOICE_ID with invalid ID falls through to normal resolution" do
    ENV["WRITING_VOICE_ID"] = "999999"
    builder = TestBuilder.new
    # Should fall through to primary_for(author) which returns garry_voice
    assert_equal writing_voices(:garry_voice), builder.voice_source
  ensure
    ENV.delete("WRITING_VOICE_ID")
  end

  test "voice_dna uses WritingVoice when available" do
    result = @builder.voice_dna
    assert_includes result, "How Garry Actually Sounds"
    assert_includes result, "Direct, high-momentum"
  end

  test "voice_dna falls back to GarryVoiceConcern when no voice" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.voice_dna
    # GarryVoiceConcern#default_voice_dna returns the hardcoded string
    assert_includes result, "How Garry Actually Sounds"
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  test "resolved_context_instructions returns WritingContext instructions when found" do
    result = @builder.resolved_context_instructions(article_type: "community_defense")
    ctx = writing_contexts(:community_defense)
    assert_equal ctx.context_instructions, result
  end

  test "resolved_context_instructions falls back to default_context_instructions when no context found" do
    result = @builder.resolved_context_instructions(article_type: "unknown_type")
    assert_equal "fallback type-specific instructions", result
  end

  test "resolved_context_instructions falls back when article_type is nil" do
    result = @builder.resolved_context_instructions(article_type: nil)
    assert_equal "fallback type-specific instructions", result
  end

  test "resolved_context_instructions falls back when context_instructions is empty" do
    writing_contexts(:community_defense).update_column(:context_instructions, "")
    result = @builder.resolved_context_instructions(article_type: "community_defense")
    assert_equal "fallback type-specific instructions", result
  end

  test "resolved_context_instructions prefers user-scoped context over global" do
    # admin_user's personal context should NOT be found for garry_tan
    # The personal_context fixture belongs to admin_user with slug "personal_context"
    result = @builder.resolved_context_instructions(article_type: "personal_context")
    # garry_tan has no personal context for this slug, and no global exists → fallback
    assert_equal "fallback type-specific instructions", result
  end

  test "resolved_context_instructions respects DISABLE_WRITING_CONTEXTS flag" do
    ENV["DISABLE_WRITING_CONTEXTS"] = "1"
    result = @builder.resolved_context_instructions(article_type: "community_defense")
    assert_equal "fallback type-specific instructions", result
  ensure
    ENV.delete("DISABLE_WRITING_CONTEXTS")
  end

  test "resolved_context_instructions rescues StatementInvalid" do
    original = WritingContext.method(:find_by)
    WritingContext.define_singleton_method(:find_by) { |*| raise ActiveRecord::StatementInvalid, "table missing" }
    result = @builder.resolved_context_instructions(article_type: "community_defense")
    assert_equal "fallback type-specific instructions", result
  ensure
    WritingContext.define_singleton_method(:find_by, original)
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

  # --- resolved_closing_discipline ---

  test "resolved_closing_discipline uses channel_voices closing when present" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "closing" => "End with a meditation on abundance." })
    builder = TestBuilder.new
    result = builder.resolved_closing_discipline
    assert_equal "End with a meditation on abundance.", result
  end

  test "resolved_closing_discipline falls back when closing key missing" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "email" => "email voice" })
    builder = TestBuilder.new
    result = builder.resolved_closing_discipline
    assert_includes result, "CLOSING DISCIPLINE"
  end

  test "resolved_closing_discipline falls back when no voice source" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_closing_discipline
    assert_includes result, "CLOSING DISCIPLINE"
    assert_includes result, "EVIDENCE-BACKED CONVICTION"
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

  test "resolved_context_instructions raises NotImplementedError without default_context_instructions" do
    bare_class = Class.new do
      include GarryVoiceConcern
      include VoicePromptConcern
    end
    builder = bare_class.new
    assert_raises(NotImplementedError) { builder.resolved_context_instructions(article_type: nil) }
  end

  # --- voice_dna empty fallback ---

  test "voice_dna falls back when voice_dna is empty hash" do
    writing_voices(:garry_voice).update_column(:voice_dna, {})
    builder = TestBuilder.new
    result = builder.voice_dna
    # VoiceDnaRenderer.render({}) returns "", so .presence triggers fallback
    assert_includes result, "How Garry Actually Sounds"
  end

  # --- Per-post voice/context override tests ---

  test "voice_source prefers active post override voice" do
    voice = writing_voices(:admin_active_voice)
    post = posts(:draft_post)
    post.update_columns(writing_voice_id: voice.id)

    builder = TestBuilder.new(post: post)
    assert_equal voice, builder.voice_source
  end

  test "voice_source falls through when post override voice is archived" do
    archived = writing_voices(:archived_voice)
    post = posts(:draft_post)
    post.update_columns(writing_voice_id: archived.id)

    builder = TestBuilder.new(post: post)
    # Should fall through to primary_for(author), which is admin_active_voice for admin_user
    result = builder.voice_source
    assert_not_equal archived, result
    assert_equal writing_voices(:admin_active_voice), result
  end

  test "voice_source falls through when post has no writing_voice" do
    post = posts(:draft_post)
    post.update_columns(writing_voice_id: nil)

    builder = TestBuilder.new(post: post)
    # Falls through to primary_for(post.author) — admin_user's primary voice
    result = builder.voice_source
    assert_equal writing_voices(:admin_active_voice), result
  end

  test "resolved_context_instructions prefers post override context" do
    ctx = writing_contexts(:tech_showcase)
    post = posts(:draft_post)
    post.update_columns(writing_context_id: ctx.id)

    builder = TestBuilder.new(post: post)
    result = builder.resolved_context_instructions(article_type: "community_defense")
    # Post override wins over article_type slug lookup
    assert_equal ctx.context_instructions, result
  end

  test "resolved_context_instructions falls through when post has no writing_context" do
    post = posts(:draft_post)
    post.update_columns(writing_context_id: nil)

    builder = TestBuilder.new(post: post)
    result = builder.resolved_context_instructions(article_type: "community_defense")
    # Falls through to slug-based lookup
    assert_equal writing_contexts(:community_defense).context_instructions, result
  end

  test "resolved_context_instructions post override wins even when article_type is nil" do
    ctx = writing_contexts(:policy_argument)
    post = posts(:draft_post)
    post.update_columns(writing_context_id: ctx.id)

    builder = TestBuilder.new(post: post)
    # article_type is nil, but post override should still return context instructions
    result = builder.resolved_context_instructions(article_type: nil)
    assert_equal ctx.context_instructions, result
  end

  # --- resolved_x_thread_voice ---

  test "resolved_x_thread_voice returns x_thread channel voice when present" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "x_thread" => "Punchy, opinionated, founder energy." })
    builder = TestBuilder.new
    result = builder.resolved_x_thread_voice
    assert_equal "Punchy, opinionated, founder energy.", result
  end

  test "resolved_x_thread_voice returns nil when no voice source" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    result = @builder.resolved_x_thread_voice
    assert_nil result
  ensure
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  test "resolved_x_thread_voice returns nil when x_thread channel is empty" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "x_thread" => "" })
    builder = TestBuilder.new
    assert_nil builder.resolved_x_thread_voice
  end

  test "resolved_x_thread_voice returns nil when x_thread key missing from channel_voices" do
    writing_voices(:garry_voice).update_column(:channel_voices, { "email" => "email voice" })
    builder = TestBuilder.new
    assert_nil builder.resolved_x_thread_voice
  end

  # --- interpolate_template ---

  test "interpolate_template replaces all present vars" do
    template = "Hello {{name}}, welcome to {{place}}."
    result = @builder.send(:interpolate_template, template, { name: "Mike", place: "SF" })
    assert_equal "Hello Mike, welcome to SF.", result
  end

  test "interpolate_template leaves unmatched keys as-is" do
    template = "Hello {{name}}, your {{missing}} is ready."
    result = @builder.send(:interpolate_template, template, { name: "Mike" })
    assert_equal "Hello Mike, your {{missing}} is ready.", result
  end

  test "interpolate_template accepts string keys" do
    template = "Hello {{name}}."
    result = @builder.send(:interpolate_template, template, { "name" => "Mike" })
    assert_equal "Hello Mike.", result
  end

  test "interpolate_template handles empty vars" do
    template = "Hello {{name}}."
    result = @builder.send(:interpolate_template, template, {})
    assert_equal "Hello {{name}}.", result
  end

  # --- resolved_context_instructions with vars ---

  test "resolved_context_instructions interpolates vars into context" do
    result = @builder.resolved_context_instructions(
      article_type: "x_thread",
      vars: { account_handle: "@garrytan", author_name: "Garry Tan" }
    )
    assert_includes result, "@garrytan"
    assert_includes result, "Garry Tan"
    assert_not_includes result, "{{account_handle}}"
    assert_not_includes result, "{{author_name}}"
  end

  test "resolved_context_instructions without vars returns raw template" do
    result = @builder.resolved_context_instructions(article_type: "x_thread")
    assert_includes result, "{{account_handle}}"
    assert_includes result, "{{author_name}}"
  end

  # --- @voice_override_id (priority 0 in resolve_voice) ---

  class OverrideTestBuilder < TestBuilder
    def initialize(voice_override_id: nil, **kwargs)
      super(**kwargs)
      @voice_override_id = voice_override_id
    end
  end

  test "voice_override_id returns that voice when valid and active" do
    voice = writing_voices(:garry_voice)
    builder = OverrideTestBuilder.new(voice_override_id: voice.id)
    assert_equal voice, builder.voice_source
  end

  test "voice_override_id falls through when voice not found" do
    builder = OverrideTestBuilder.new(voice_override_id: 999999)
    # Falls through to normal resolution — should find Garry's primary
    assert_equal writing_voices(:garry_voice), builder.voice_source
  end

  test "voice_override_id falls through when voice is archived" do
    voice = writing_voices(:garry_voice)
    voice.update_column(:status, "archived")
    builder = OverrideTestBuilder.new(voice_override_id: voice.id)
    # Falls through — archived voice not returned by .active scope
    assert_nil builder.voice_source
  ensure
    voice.update_column(:status, "active")
  end

  test "voice_override_id nil uses normal resolution chain" do
    builder = OverrideTestBuilder.new(voice_override_id: nil)
    assert_equal writing_voices(:garry_voice), builder.voice_source
  end
end
