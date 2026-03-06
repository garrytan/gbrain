require "test_helper"

class Admin::StuckJobsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─── Index ───

  test "index shows empty state when nothing is stuck" do
    get admin_stuck_jobs_path
    assert_response :success
    assert_select "p", text: /No stuck jobs/
  end

  test "index shows stuck story" do
    story = stories(:wealth_tax)
    story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    get admin_stuck_jobs_path
    assert_response :success
    assert_select "a", text: /#{story.title.truncate(60)}/
    assert_select "span", text: "generating"
  end

  test "index shows stuck x_thread" do
    thread = x_threads(:draft_thread)
    thread.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    get admin_stuck_jobs_path
    assert_response :success
    assert_select "a", text: /Thread ##{thread.id}/
  end

  test "index does not show records with non-active statuses" do
    story = stories(:wealth_tax)
    story.update_columns(generation_status: "generated", generation_started_at: 20.minutes.ago)

    get admin_stuck_jobs_path
    assert_response :success
    assert_select "p", text: /No stuck jobs/
  end

  # ─── Clear ───

  test "clear marks record as failed" do
    story = stories(:wealth_tax)
    story.update_columns(generation_status: "generating", generation_started_at: 20.minutes.ago)

    post clear_admin_stuck_job_path(id: story.id, model_key: "story")
    assert_redirected_to admin_stuck_jobs_path

    story.reload
    assert_equal "failed", story.generation_status
  end

  test "clear does not overwrite completed status" do
    story = stories(:wealth_tax)
    story.update_columns(generation_status: "generated", generation_started_at: 20.minutes.ago)

    post clear_admin_stuck_job_path(id: story.id, model_key: "story")
    assert_redirected_to admin_stuck_jobs_path
    assert_match(/no longer in an active state/, flash[:alert])

    story.reload
    assert_equal "generated", story.generation_status
  end

  test "clear rejects invalid model_key" do
    post clear_admin_stuck_job_path(id: 1, model_key: "invalid_model")
    assert_response :not_found
  end

  # ─── Security: model whitelist ───

  test "clear only accepts whitelisted model keys" do
    Admin::StuckJobsController::MONITORED_MODELS.each_key do |key|
      assert_includes %w[post story x_thread event_ysm election channel content_media], key,
        "#{key} should be in the expected whitelist"
    end
  end
end
