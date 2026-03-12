# frozen_string_literal: true

require "test_helper"

class VoiceLabRunTest < ActiveSupport::TestCase
  test "valid with required fields" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "sample",
      channel: "post",
      status: "pending"
    )
    assert run.valid?
  end

  test "validates model_tier inclusion" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "turbo"
    )
    assert_not run.valid?
    assert_includes run.errors[:model_tier], "is not included in the list"
  end

  test "validates run_type inclusion" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "benchmark"
    )
    assert_not run.valid?
    assert_includes run.errors[:run_type], "is not included in the list"
  end

  test "validates channel inclusion" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      channel: "sms"
    )
    assert_not run.valid?
    assert_includes run.errors[:channel], "is not included in the list"
  end

  test "channel allows nil for eval runs" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      run_type: "eval",
      channel: nil,
      status: "pending"
    )
    assert run.valid?, "Eval run with nil channel should be valid: #{run.errors.full_messages}"
  end

  test "validates status inclusion" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      status: "exploding"
    )
    assert_not run.valid?
    assert_includes run.errors[:status], "is not included in the list"
  end

  test "validates eval_suite when present" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      eval_suite: "invalid_suite"
    )
    assert_not run.valid?
  end

  test "eval_suite allows nil" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      eval_suite: nil
    )
    assert run.valid?
  end

  test "tier_config returns model configuration" do
    run = VoiceLabRun.new(model_tier: "fast")
    config = run.tier_config
    assert_equal "claude-haiku-4-5-20251001", config[:model]
    assert_equal 5, config[:est_seconds]
  end

  test "eval_tier_config returns eval tier configuration" do
    run = VoiceLabRun.new(model_tier: "fast", eval_tier: "quick")
    config = run.eval_tier_config
    assert_equal "Quick", config[:label]
    assert_equal 5, config[:est_minutes]
  end

  test "MODEL_TIERS covers all valid tiers" do
    %w[fast standard full].each do |tier|
      assert VoiceLabRun::MODEL_TIERS.key?(tier), "Missing tier config: #{tier}"
    end
  end

  test "EVAL_TIERS covers all valid eval tiers" do
    %w[quick lfg mega].each do |tier|
      assert VoiceLabRun::EVAL_TIERS.key?(tier), "Missing eval tier config: #{tier}"
    end
  end

  test "in_progress? returns true for pending/generating/running" do
    %w[pending generating running].each do |status|
      run = VoiceLabRun.new(status: status)
      assert run.in_progress?, "Expected in_progress? for status=#{status}"
    end
  end

  test "in_progress? returns false for completed/failed" do
    %w[completed failed].each do |status|
      run = VoiceLabRun.new(status: status)
      assert_not run.in_progress?, "Expected not in_progress? for status=#{status}"
    end
  end

  test "duration_seconds calculates correctly" do
    run = VoiceLabRun.new(started_at: 60.seconds.ago, completed_at: Time.current)
    assert_in_delta 60, run.duration_seconds, 2
  end

  test "duration_seconds returns nil when timestamps missing" do
    assert_nil VoiceLabRun.new.duration_seconds
    assert_nil VoiceLabRun.new(started_at: Time.current).duration_seconds
  end

  test "scope samples filters by run_type" do
    user = users(:garry_tan)
    voice = writing_voices(:garry_voice)
    sample = VoiceLabRun.create!(user: user, writing_voice: voice, model_tier: "fast", run_type: "sample", status: "pending")
    eval_run = VoiceLabRun.create!(user: user, writing_voice: voice, model_tier: "fast", run_type: "eval", status: "pending")

    assert_includes VoiceLabRun.samples, sample
    assert_not_includes VoiceLabRun.samples, eval_run
  end

  test "scope evals filters by run_type" do
    user = users(:garry_tan)
    voice = writing_voices(:garry_voice)
    sample = VoiceLabRun.create!(user: user, writing_voice: voice, model_tier: "fast", run_type: "sample", status: "pending")
    eval_run = VoiceLabRun.create!(user: user, writing_voice: voice, model_tier: "fast", run_type: "eval", status: "pending")

    assert_includes VoiceLabRun.evals, eval_run
    assert_not_includes VoiceLabRun.evals, sample
  end

  test "belongs_to target_user is optional" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast",
      target_user_id: nil
    )
    assert run.valid?
  end
end
