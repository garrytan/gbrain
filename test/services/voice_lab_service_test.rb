# frozen_string_literal: true

require "test_helper"

class VoiceLabServiceTest < ActiveSupport::TestCase
  setup do
    @user = users(:garry_tan)
    @voice = writing_voices(:garry_voice)
  end

  test "generate! sets status to generating then completed for post channel" do
    run = VoiceLabRun.create!(
      user: @user, writing_voice: @voice, model_tier: "fast",
      run_type: "sample", channel: "post", status: "pending",
      concept: "Housing policy in SF"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "# Housing Crisis\n\nSan Francisco needs more housing.",
      content_blocks: [],
      tool_use: nil,
      thinking_blocks: [],
      citations: nil,
      stop_reason: "end_turn",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 100, output_tokens: 50, latency_ms: 500 }
    })

    VoiceLabService.new(run).generate!
    run.reload

    assert_equal "completed", run.status
    assert_equal "Housing Crisis", run.output_title
    assert_includes run.output_body, "San Francisco"
    assert run.generation_time_ms.present?
    assert run.token_count.present?
    assert run.started_at.present?
    assert run.completed_at.present?
    assert_equal "post", run.channel
  end

  test "generate! handles concept-based prompt when no bundle" do
    run = VoiceLabRun.create!(
      user: @user, writing_voice: @voice, model_tier: "standard",
      run_type: "sample", channel: "post", status: "pending",
      concept: "Tech industry trends"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Tech is changing fast.",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 200, output_tokens: 100, latency_ms: 1000 }
    })

    VoiceLabService.new(run).generate!
    run.reload

    assert_equal "completed", run.status
    assert run.generation_prompt.present?
    assert_includes run.generation_prompt, "VOICE DNA" if @voice.voice_dna.present?
  end

  test "generate! fails with clear error for email channel without target_user" do
    run = VoiceLabRun.create!(
      user: @user, writing_voice: @voice, model_tier: "fast",
      run_type: "sample", channel: "digest", status: "pending",
      target_user_id: nil
    )

    assert_raises(VoiceLabService::GenerationError) do
      VoiceLabService.new(run).generate!
    end

    run.reload
    assert_equal "failed", run.status
    assert_includes run.error_message, "target user"
  end

  test "generate! sets status to failed on LLM error" do
    run = VoiceLabRun.create!(
      user: @user, writing_voice: @voice, model_tier: "fast",
      run_type: "sample", channel: "post", status: "pending",
      concept: "Test"
    )

    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API timeout"))

    assert_raises(StandardError) do
      VoiceLabService.new(run).generate!
    end

    run.reload
    assert_equal "failed", run.status
    assert_includes run.error_message, "API timeout"
    assert run.completed_at.present?
  end

  test "estimate_cost delegates to AnthropicAdapter.cost_estimate" do
    run = VoiceLabRun.new(writing_voice: @voice)
    service = VoiceLabService.new(run)

    metadata = { input_tokens: 1000, output_tokens: 500 }
    result = service.send(:estimate_cost, metadata, "claude-sonnet-4-6")
    expected = AnthropicAdapter.cost_estimate("claude-sonnet-4-6", 1000, 500)

    assert_equal expected, result
  end

  test "estimate_cost returns nil for nil metadata" do
    run = VoiceLabRun.new(writing_voice: @voice)
    service = VoiceLabService.new(run)

    assert_nil service.send(:estimate_cost, nil, "claude-sonnet-4-6")
  end

  test "inject_voice! overrides voice_source on builder" do
    run = VoiceLabRun.new(writing_voice: @voice)
    service = VoiceLabService.new(run)

    # Create a dummy builder that includes VoicePromptConcern
    builder_class = Class.new do
      include GarryVoiceConcern
      include VoicePromptConcern
      def resolve_author; nil; end
    end
    builder = builder_class.new

    service.send(:inject_voice!, builder)
    assert_equal @voice, builder.voice_source
  end
end
