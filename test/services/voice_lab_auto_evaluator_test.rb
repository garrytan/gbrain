# frozen_string_literal: true

require "test_helper"

class VoiceLabAutoEvaluatorTest < ActiveSupport::TestCase
  setup do
    @admin = users(:admin_user)
    @voice = writing_voices(:garry_voice)
  end

  test "skips non-sample runs" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "eval", status: "completed", model_tier: "standard"
    )
    VoiceLabAutoEvaluator.new(run).evaluate
    assert_nil run.reload.scores&.dig("auto_eval")
  end

  test "skips non-completed runs" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "generating", model_tier: "standard"
    )
    VoiceLabAutoEvaluator.new(run).evaluate
    assert_nil run.reload.scores&.dig("auto_eval")
  end

  test "skips runs with empty output body" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "completed", model_tier: "standard",
      output_body: nil
    )
    VoiceLabAutoEvaluator.new(run).evaluate
    assert_nil run.reload.scores&.dig("auto_eval")
  end

  test "skips already-evaluated runs" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "completed", model_tier: "standard",
      output_body: "Test output",
      scores: { "auto_eval" => { "status" => "completed", "pg_approval" => { "score" => 0.7 } } }
    )
    # Should not call PersonaJudgeService at all
    PersonaJudgeService.expects(:evaluate).never
    VoiceLabAutoEvaluator.new(run).evaluate
  end

  test "happy path evaluates both judges and writes scores" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "completed", model_tier: "standard",
      output_title: "Test Title", output_body: "Test body content"
    )

    PersonaJudgeService.stubs(:evaluate).with(:pg_approval, has_entries(title: "Test Title", body: "Test body content"))
      .returns({ score: 0.75, critique: "Sharp writing" })
    PersonaJudgeService.stubs(:evaluate).with(:berkeley_reader, has_entries(title: "Test Title", body: "Test body content"))
      .returns({ score: 0.65, critique: "Interesting read" })

    VoiceLabAutoEvaluator.new(run).evaluate

    run.reload
    auto_eval = run.scores["auto_eval"]
    assert_equal "completed", auto_eval["status"]
    assert_equal 0.75, auto_eval.dig("pg_approval", "score")
    assert_equal "Sharp writing", auto_eval.dig("pg_approval", "critique")
    assert_equal 0.65, auto_eval.dig("berkeley_reader", "score")
  end

  test "partial failure records one score and one error" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: @voice,
      run_type: "sample", status: "completed", model_tier: "standard",
      output_title: "Title", output_body: "Body"
    )

    PersonaJudgeService.stubs(:evaluate).with(:pg_approval, anything)
      .returns({ score: 0.8, critique: "Good" })
    PersonaJudgeService.stubs(:evaluate).with(:berkeley_reader, anything)
      .returns({ score: nil, error: "Faraday::TimeoutError: timed out" })

    VoiceLabAutoEvaluator.new(run).evaluate

    run.reload
    auto_eval = run.scores["auto_eval"]
    assert_equal "completed", auto_eval["status"]
    assert_equal 0.8, auto_eval.dig("pg_approval", "score")
    assert_includes auto_eval.dig("berkeley_reader", "error"), "TimeoutError"
  end
end
