# frozen_string_literal: true

require "test_helper"

class VoiceLabRunTest < ActiveSupport::TestCase
  test "valid with required fields" do
    run = VoiceLabRun.new(
      user: users(:garry_tan),
      writing_voice: writing_voices(:garry_voice),
      model_tier: "fast"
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

  test "tier_config returns model configuration" do
    run = VoiceLabRun.new(model_tier: "fast")
    config = run.tier_config
    assert_equal "claude-haiku-4-5-20251001", config[:model]
    assert_equal 5, config[:est_seconds]
  end

  test "MODEL_TIERS covers all valid tiers" do
    %w[fast standard full].each do |tier|
      assert VoiceLabRun::MODEL_TIERS.key?(tier), "Missing tier config: #{tier}"
    end
  end
end
