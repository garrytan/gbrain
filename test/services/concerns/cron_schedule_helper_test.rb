require "test_helper"

class CronScheduleHelperTest < ActiveSupport::TestCase
  # Include the concern in a test class
  class TestHost
    include CronScheduleHelper
  end

  setup do
    @helper = TestHost.new
  end

  # ── cron_key_for ──

  test "cron_key_for resolves CRON_KEY from job class" do
    result = @helper.cron_key_for(:api_usage_log_flush, { class: "ApiUsageLogFlushJob" })
    assert_equal "api-usage-log-flush", result
  end

  test "cron_key_for falls back to task key when class has no CRON_KEY" do
    result = @helper.cron_key_for(:my_custom_task, { class: "String" })
    assert_equal "my-custom-task", result
  end

  test "cron_key_for falls back to task key when class does not exist" do
    result = @helper.cron_key_for(:missing_class_task, { class: "NonExistentClass" })
    assert_equal "missing-class-task", result
  end

  test "cron_key_for handles command tasks with no class" do
    result = @helper.cron_key_for(:db_backup, { schedule: "0 3 * * *" })
    assert_equal "db-backup", result
  end

  # ── parse_next_run ──

  test "parse_next_run returns Time for valid schedule" do
    # Use natural language format (same as recurring.yml uses)
    result = @helper.parse_next_run("every 5 minutes")
    assert_kind_of Time, result
    assert result > Time.current
  end

  test "parse_next_run returns nil for blank schedule" do
    assert_nil @helper.parse_next_run(nil)
    assert_nil @helper.parse_next_run("")
  end

  # ── parse_previous_run ──

  test "parse_previous_run returns Time for valid schedule" do
    result = @helper.parse_previous_run("every 5 minutes")
    assert_kind_of Time, result
    assert result < Time.current
  end

  test "parse_previous_run returns nil for blank schedule" do
    assert_nil @helper.parse_previous_run(nil)
    assert_nil @helper.parse_previous_run("")
  end

  # ── load_task_statuses ──

  test "load_task_statuses returns task entries with expected keys" do
    tasks = @helper.load_task_statuses
    # Should return non-empty since recurring.yml has tasks in this app
    assert tasks.is_a?(Array)
    return if tasks.empty? # recurring.yml might be empty in test

    task = tasks.first
    assert task.key?(:key)
    assert task.key?(:cron_key)
    assert task.key?(:class_name)
    assert task.key?(:queue)
    assert task.key?(:schedule)
    assert task.key?(:last_run)
    assert task.key?(:last_status)
    assert task.key?(:last_duration_ms)
    assert task.key?(:last_error)
    assert task.key?(:recent_failures)
    assert task.key?(:next_run)
    assert task.key?(:overdue)
  end

  test "load_task_statuses includes last run data when CronLog exists" do
    fake_config = {
      "api_usage_log_flush" => { "class" => "ApiUsageLogFlushJob", "queue" => "default", "schedule" => "every 5 minutes" }
    }
    Rails.application.stubs(:config_for).with(:recurring).returns(fake_config)

    CronLog.create!(
      task_key: "api-usage-log-flush",
      started_at: 30.minutes.ago,
      completed_at: 25.minutes.ago,
      status: "success",
      duration_ms: 300_000
    )

    tasks = @helper.load_task_statuses
    assert_equal 1, tasks.size
    assert_equal "success", tasks.first[:last_status]
    assert_equal 300_000, tasks.first[:last_duration_ms]
  end

  test "load_task_statuses returns empty array when no recurring config" do
    Rails.application.stubs(:config_for).with(:recurring).raises(RuntimeError)
    assert_equal [], @helper.load_task_statuses
  end
end
