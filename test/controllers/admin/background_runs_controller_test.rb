require "test_helper"

class Admin::BackgroundRunsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  test "index renders successfully" do
    get admin_background_runs_path
    assert_response :success
    assert_match "Background Runs", response.body
  end

  test "index requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))
    get admin_background_runs_path
    assert_response :redirect
  end

  test "index with type filter" do
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "complete",
      started_at: Time.current
    )

    get admin_background_runs_path(type: "processing")
    assert_response :success
    assert_match "Post Gen", response.body
  end

  test "index with time range filter excludes old processing runs" do
    old_run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "complete",
      started_at: 2.hours.ago
    )

    get admin_background_runs_path(range: "1h", type: "processing")
    assert_response :success
    # The 2-hour-old processing run should not appear when filtering to 1h + processing type
    assert_match "No background runs found", response.body
  end

  test "index renders empty state when no runs match" do
    # Use a type filter with no matching runs in 1h window
    get admin_background_runs_path(range: "1h", type: "voice_lab")
    assert_response :success
    assert_match "No background runs found", response.body
  end

  test "index with status filter" do
    ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "failed",
      started_at: Time.current
    )

    get admin_background_runs_path(status: "failed")
    assert_response :success
    assert_match "Failed", response.body
  end

  private

  def sign_out_and_sign_in_as(user)
    cookies.delete(CookieNames.session.to_s)
    cookies.delete(CookieNames.admin.to_s)
    sign_in_as(user)
  end
end
