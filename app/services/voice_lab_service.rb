# frozen_string_literal: true

# Generates Quick Sample content through real prompt builder pipelines,
# forcing a specific WritingVoice via define_singleton_method override.
#
# ┌─────────────────────────────────────────────────────┐
# │  Voice override: in-process                          │
# │                                                      │
# │  builder.define_singleton_method(:voice_source)      │
# │    preempts VoicePromptConcern memoization           │
# │    (defined?(@voice_source) is false on overridden)  │
# │                                                      │
# │  For eval subprocess: WRITING_VOICE_ID env var       │
# │    (see VoicePromptConcern#resolve_voice)            │
# └─────────────────────────────────────────────────────┘
#
# Usage:
#   VoiceLabService.new(run).generate!
class VoiceLabService
  class GenerationError < StandardError; end

  def initialize(run)
    @run = run
    @voice = run.writing_voice
  end

  def generate!
    @run.update!(status: "generating", started_at: Time.current)

    result = case @run.channel
    when "post" then generate_post
    when "digest" then generate_email(:digest)
    when "reply" then generate_email(:reply)
    when "welcome" then generate_email(:welcome)
    else raise GenerationError, "Unknown channel: #{@run.channel}"
    end

    @run.update!(
      status: "completed",
      completed_at: Time.current,
      output_title: result[:title],
      output_body: result[:body],
      generation_prompt: result[:prompt]&.truncate(50_000),
      generation_response: result[:raw_response]&.truncate(50_000),
      generation_time_ms: result[:generation_time_ms],
      token_count: result[:token_count],
      estimated_cost: result[:estimated_cost],
      model_id: result[:model_id]
    )
  rescue => e
    @run.update!(
      status: "failed",
      completed_at: Time.current,
      error_message: "#{e.class}: #{e.message}".truncate(2000)
    )
    raise
  end

  private

  def generate_post
    model_config = @run.tier_config
    adapter = AnthropicAdapter.new(model: model_config[:model])

    bundle = @run.content_bundle
    if bundle
      builder = PostPromptBuilder.new(bundle, user_prompt: @run.concept)
      inject_voice!(builder)
      prompt = builder.build
    else
      # No bundle — use concept directly with voice DNA as system context
      prompt = build_concept_prompt
    end

    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    response = adapter.chat(
      messages: [{ role: "user", content: prompt }],
      max_tokens: 4000
    )
    elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000).to_i

    {
      title: extract_title(response[:content]),
      body: response[:content],
      prompt: prompt,
      raw_response: response[:content],
      generation_time_ms: elapsed_ms,
      token_count: (response.dig(:metadata, :input_tokens) || 0) + (response.dig(:metadata, :output_tokens) || 0),
      estimated_cost: estimate_cost(response[:metadata], model_config[:model]),
      model_id: response.dig(:metadata, :model) || model_config[:model]
    }
  end

  def generate_email(channel)
    target_user = @run.target_user
    raise GenerationError, "Email channels require a target user" unless target_user

    model_config = @run.tier_config
    adapter = AnthropicAdapter.new(model: model_config[:model])

    build_result = build_email_prompt(channel, target_user)
    builder = build_result[:builder]
    inject_voice!(builder)
    prompt_data = builder.build

    started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    response = adapter.chat(
      system: prompt_data[:system],
      messages: [{ role: "user", content: prompt_data[:user_message] }],
      tools: [prompt_data[:tool]],
      tool_choice: { type: "tool", name: prompt_data[:tool][:name] },
      max_tokens: 4000
    )
    elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000).to_i

    tool_use = response[:tool_use]&.first
    tool_input = tool_use&.dig(:input) || {}

    {
      title: tool_input["subject"] || tool_input["email_subject"] || "(no subject)",
      body: tool_input["body"] || tool_input["email_body"] || response[:content],
      prompt: "#{prompt_data[:system]}\n\n---\n\n#{prompt_data[:user_message]}",
      raw_response: (tool_input.presence || response[:content]).to_s.truncate(50_000),
      generation_time_ms: elapsed_ms,
      token_count: (response.dig(:metadata, :input_tokens) || 0) + (response.dig(:metadata, :output_tokens) || 0),
      estimated_cost: estimate_cost(response[:metadata], model_config[:model]),
      model_id: response.dig(:metadata, :model) || model_config[:model]
    }
  end

  # Override voice_source on the builder instance so VoicePromptConcern
  # uses our forced voice instead of the normal resolution chain.
  def inject_voice!(builder)
    voice = @voice
    builder.define_singleton_method(:voice_source) { voice }
  end

  def build_concept_prompt
    voice_section = VoiceDnaRenderer.render(@voice.voice_dna) if @voice.voice_dna.present?
    guide = @voice.voice_guide

    parts = []
    parts << "VOICE DNA:\n#{voice_section}" if voice_section.present?
    parts << "VOICE GUIDE:\n#{guide}" if guide.present?
    parts << "Write a post about the following topic. Include a title on the first line.\n\n#{@run.concept}"
    parts.join("\n\n")
  end

  def build_email_prompt(channel, user)
    screening = user.applicant_screening

    case channel
    when :digest
      context_result = DigestContextBuilder.build(user, recent_post_catalog)
      builder = DigestPromptBuilder.new(
        user_context: context_result[:user_context],
        posts: context_result[:posts]
      )
      { builder: builder }
    when :reply
      reply = user.user_replies.order(created_at: :desc).first
      raise GenerationError, "No reply found for target user" unless reply
      thread = [reply.user_email, reply].compact
      builder = ResponsePromptBuilder.new(
        reply: reply,
        conversation_thread: thread,
        user: user,
        screening: screening
      )
      { builder: builder }
    when :welcome
      builder = WelcomePromptBuilder.new(
        user: user,
        screening: screening
      )
      { builder: builder }
    end
  end

  def recent_post_catalog
    Post.published.includes(:channels).order(published_at: :desc).limit(10).map do |post|
      {
        "id" => post.id,
        "title" => post.title,
        "tldr" => post.tldr,
        "url" => "/posts/#{post.slug}",
        "channels" => post.channels.map(&:name),
        "published_at" => post.published_at&.iso8601
      }
    end
  end

  def extract_title(content)
    return nil if content.blank?
    first_line = content.lines.first&.strip
    # Strip markdown heading prefix
    first_line&.sub(/\A#+\s*/, "")&.truncate(200)
  end

  def estimate_cost(metadata, model)
    return nil unless metadata
    input = metadata[:input_tokens] || 0
    output = metadata[:output_tokens] || 0
    # Approximate pricing per 1M tokens
    rates = {
      "claude-haiku-4-5-20251001" => { input: 0.80, output: 4.00 },
      "claude-sonnet-4-6" => { input: 3.00, output: 15.00 },
      "claude-opus-4-6" => { input: 15.00, output: 75.00 }
    }
    rate = rates[model] || rates["claude-sonnet-4-6"]
    ((input * rate[:input] + output * rate[:output]) / 1_000_000.0).round(4)
  end
end
