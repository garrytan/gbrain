# frozen_string_literal: true

require "test_helper"
require_relative "../concerns/voice_mode_support"

class VoiceModeSupportTest < ActiveSupport::TestCase
  # Test harness: a minimal class that includes VoiceModeSupport
  class TestRunner
    include VoiceModeSupport
  end

  setup do
    @runner = TestRunner.new
  end

  teardown do
    ENV.delete("VOICE_MODE")
    ENV.delete("DISABLE_WRITING_VOICES")
  end

  # --- voice_mode class method ---

  test "voice_mode defaults to treatment" do
    ENV.delete("VOICE_MODE")
    assert_equal "treatment", TestRunner.voice_mode
  end

  test "voice_mode reads VOICE_MODE env" do
    ENV["VOICE_MODE"] = "control"
    assert_equal "control", TestRunner.voice_mode
  end

  # --- apply_voice_mode! ---

  test "apply_voice_mode! sets DISABLE_WRITING_VOICES for control" do
    ENV["VOICE_MODE"] = "control"
    @runner.apply_voice_mode!
    assert_equal "1", ENV["DISABLE_WRITING_VOICES"]
  end

  test "apply_voice_mode! clears DISABLE_WRITING_VOICES for treatment" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    ENV["VOICE_MODE"] = "treatment"
    @runner.apply_voice_mode!
    assert_nil ENV["DISABLE_WRITING_VOICES"]
  end

  test "apply_voice_mode! clears DISABLE_WRITING_VOICES when no VOICE_MODE set" do
    ENV["DISABLE_WRITING_VOICES"] = "1"
    ENV.delete("VOICE_MODE")
    @runner.apply_voice_mode!
    assert_nil ENV["DISABLE_WRITING_VOICES"]
  end

  test "apply_voice_mode! is idempotent" do
    ENV["VOICE_MODE"] = "control"
    @runner.apply_voice_mode!
    @runner.apply_voice_mode!
    assert_equal "1", ENV["DISABLE_WRITING_VOICES"]
  end
end
