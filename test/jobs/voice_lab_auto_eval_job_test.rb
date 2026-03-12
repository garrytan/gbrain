# frozen_string_literal: true

require "test_helper"

class VoiceLabAutoEvalJobTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @voice = writing_voices(:garry_voice)
  end

  test "calls evaluator for valid run" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "completed", model_tier: "standard",
      output_title: "Title", output_body: "Body"
    )

    evaluated = false
    VoiceLabAutoEvaluator.any_instance.stubs(:evaluate).with { evaluated = true }

    VoiceLabAutoEvalJob.perform_now(run.id)
    assert evaluated
  end

  test "handles RecordNotFound gracefully" do
    # Should not raise
    VoiceLabAutoEvalJob.perform_now(999_999_999)
  end

  test "handles evaluator errors gracefully" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "completed", model_tier: "standard",
      output_body: "Body"
    )

    VoiceLabAutoEvaluator.any_instance.stubs(:evaluate).raises(StandardError, "boom")
    # Should not raise — job rescues StandardError
    VoiceLabAutoEvalJob.perform_now(run.id)
  end
end
