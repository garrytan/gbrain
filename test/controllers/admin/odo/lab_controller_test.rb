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
    run = VoiceLabRun.last
    assert_redirected_to admin_odo_lab_path(run_id: run.id)

    assert_equal voice, run.writing_voice
    assert_equal "fast", run.model_tier
    assert_equal "Write about SF housing", run.concept
    assert_equal @admin, run.user
    assert_equal "sample", run.run_type
    assert_equal "pending", run.status
  end

  test "run_eval creates an eval run" do
    voice = writing_voices(:garry_voice)
    assert_difference "VoiceLabRun.count", 1 do
      post run_eval_admin_odo_lab_path, params: {
        voice_id: voice.id,
        eval_suite: "post_generation",
        eval_tier: "quick"
      }
    end

    run = VoiceLabRun.last
    assert_equal "eval", run.run_type
    assert_equal "post_generation", run.eval_suite
    assert_equal "quick", run.eval_tier
    assert run.eval_label.present?
    assert_redirected_to admin_odo_lab_path(run_id: run.id)
  end

  test "run_status returns JSON with rich metadata" do
    voice = writing_voices(:garry_voice)
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: voice,
      model_tier: "fast", run_type: "sample", status: "completed",
      channel: "post", concept: "Write about SF housing",
      output_title: "Test", output_body: "Body"
    )

    get run_status_admin_odo_lab_path, params: { run_id: run.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "completed", data["status"]
    assert_equal "Test", data["output_title"]
    assert_equal "sample", data["run_type"]
    # Rich metadata fields
    assert_equal voice.name, data["voice_name"]
    assert_equal "fast", data["model_tier"]
    assert_equal "Fast", data["model_tier_label"]
    assert_equal "claude-haiku-4-5-20251001", data["model_name"]
    assert_equal 5, data["est_seconds"]
    assert_equal 0.04, data["est_cost_tier"]
    assert_equal "post", data["channel"]
    assert_equal "Write about SF housing", data["concept"]
  end

  test "run_status returns eval metadata for eval runs" do
    voice = writing_voices(:garry_voice)
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: voice,
      model_tier: "standard", run_type: "eval", status: "running",
      eval_suite: "post_generation", eval_tier: "quick",
      eval_label: "voice_lab_test123", started_at: Time.current
    )

    get run_status_admin_odo_lab_path, params: { run_id: run.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "running", data["status"]
    assert_equal "eval", data["run_type"]
    assert_equal "post_generation", data["eval_suite"]
    assert_equal "quick", data["eval_tier"]
    assert_equal "Quick", data["eval_tier_label"]
    assert_equal 5, data["est_minutes"]
    assert_equal 2.0, data["est_cost_eval"]
  end

  test "show loads active_run when param present" do
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: writing_voices(:garry_voice),
      model_tier: "fast", run_type: "sample", status: "completed"
    )

    get admin_odo_lab_path(active_run: run.id)
    assert_response :success
  end

  test "show renders rich status card for in-progress run" do
    voice = writing_voices(:garry_voice)
    run = VoiceLabRun.create!(
      user: @admin, writing_voice: voice,
      model_tier: "standard", run_type: "sample", status: "generating",
      channel: "post", concept: "Test concept", started_at: Time.current
    )

    get admin_odo_lab_path(active_run: run.id)
    assert_response :success
    assert_match "Quick Sample", response.body
    assert_includes response.body, ERB::Util.html_escape(voice.name)
    assert_match "Generating", response.body
    assert_match "lab-status-card", response.body
    assert_match "lab-step-active", response.body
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
