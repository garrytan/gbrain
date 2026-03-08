# frozen_string_literal: true

require "test_helper"

class Admin::Odo::LabControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "show renders lab page" do
    get admin_odo_lab_path
    assert_response :success
    assert_match "Voice Lab", response.body
  end

  test "generate creates a lab run" do
    voice = writing_voices(:garry_voice)
    assert_difference "VoiceLabRun.count", 1 do
      post generate_admin_odo_lab_path, params: {
        voice_id: voice.id,
        model_tier: "fast",
        concept: "Write about SF housing"
      }
    end
    assert_redirected_to admin_odo_lab_path

    run = VoiceLabRun.last
    assert_equal voice, run.writing_voice
    assert_equal "fast", run.model_tier
    assert_equal "Write about SF housing", run.concept
    assert_equal @admin, run.user
  end

  test "generate rejects inactive voice" do
    voice = writing_voices(:garry_voice)
    voice.update_column(:status, "archived")
    assert_no_difference "VoiceLabRun.count" do
      post generate_admin_odo_lab_path, params: {
        voice_id: voice.id,
        model_tier: "fast",
        concept: "Test"
      }
    end
    assert_response :not_found
  end
end
