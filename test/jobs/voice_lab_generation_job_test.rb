# frozen_string_literal: true

require "test_helper"

class VoiceLabGenerationJobTest < ActiveSupport::TestCase
  test "performs generation for pending run" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "sample",
      channel: "post",
      status: "pending",
      concept: "Test concept"
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "# Test\n\nTest output.",
      metadata: { model: "claude-haiku-4-5-20251001", input_tokens: 50, output_tokens: 20, latency_ms: 300 }
    })

    VoiceLabGenerationJob.perform_now(run.id)
    run.reload

    assert_equal "completed", run.status
    assert_equal "Test", run.output_title
  end

  test "skips non-pending runs" do
    run = VoiceLabRun.create!(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      status: "completed"
    )

    # Should not call VoiceLabService at all
    VoiceLabService.any_instance.expects(:generate!).never
    VoiceLabGenerationJob.perform_now(run.id)
  end
end
