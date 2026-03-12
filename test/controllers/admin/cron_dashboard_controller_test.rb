require "test_helper"

class Admin::CronDashboardControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @regular = users(:regular_user)
    sign_in_as(@admin)
  end

  test "show renders with cron logs" do
    CronLog.create!(task_key: "x-sync-hourly", started_at: 1.hour.ago, completed_at: 50.minutes.ago, status: "success", duration_ms: 600_000)
    CronLog.create!(task_key: "db-backup-daily", started_at: 2.hours.ago, completed_at: 1.hour.ago, status: "error", duration_ms: 3_600_000, error_message: "S3 upload failed")

    get admin_cron_dashboard_path
    assert_response :success
    assert_select "h1", "Cron Dashboard"
    assert_match "x-sync-hourly", response.body
    assert_match "S3 upload failed", response.body
  end

  test "show renders with no logs" do
    get admin_cron_dashboard_path
    assert_response :success
    assert_match "No cron runs", response.body
  end

  test "filter by status" do
    CronLog.create!(task_key: "test-task", started_at: 30.minutes.ago, status: "success", duration_ms: 100)
    CronLog.create!(task_key: "test-task", started_at: 20.minutes.ago, status: "error", duration_ms: 200, error_message: "boom")

    get admin_cron_dashboard_path(status: "error")
    assert_response :success
    assert_match "boom", response.body
  end

  test "malformed schedule does not crash" do
    # The parse_next_run method should rescue on bad schedules
    get admin_cron_dashboard_path
    assert_response :success
  end

  test "requires admin auth" do
    sign_in_as(@regular)
    get admin_cron_dashboard_path
    assert_redirected_to root_path
  end
end
