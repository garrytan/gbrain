require "test_helper"

class CronHealthReportServiceTest < ActiveSupport::TestCase
  setup do
    @service = CronHealthReportService.new
  end

  test "generate returns report with successes and failures" do
    # Stub recurring.yml config since test env has no production: key
    fake_config = {
      "x_sync_hourly" => { "class" => "XSyncAllJob", "schedule" => "every hour" },
      "db_backup_daily" => { "class" => "DbBackupJob", "schedule" => "at 3am every day" }
    }
    Rails.application.stubs(:config_for).with(:recurring).returns(fake_config)

    CronLog.create!(task_key: "x-sync-hourly", started_at: 2.hours.ago, completed_at: 1.hour.ago, status: "success", duration_ms: 60_000)
    CronLog.create!(task_key: "db-backup-daily", started_at: 3.hours.ago, completed_at: 2.hours.ago, status: "error", duration_ms: 5_000, error_message: "S3 timeout")

    report = @service.generate

    assert_equal 2, report[:total_tasks]
    assert_equal 2, report[:total_runs]
    assert_equal 1, report[:successes]
    assert_equal 1, report[:failures_count]
    assert report[:failures].any? { |t| t[:key].to_s.include?("db_backup") }
  end

  test "cost summary section includes API spend" do
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat", model: "claude-sonnet-4-6",
      estimated_cost_cents: 5.0, status: "success", recorded_at: 1.hour.ago
    )

    report = @service.generate
    cost = report[:cost_summary]

    assert_equal 0.05, cost[:total_dollars]
    assert cost[:by_service]["anthropic"] > 0
    assert cost[:call_counts]["anthropic"] > 0
  end

  test "cost summary with no API data" do
    report = @service.generate
    cost = report[:cost_summary]

    assert_equal 0.0, cost[:total_dollars]
    assert_empty cost[:by_service]
  end

  test "report handles empty cron logs" do
    report = @service.generate
    assert_equal 0, report[:total_runs]
    assert_equal 0, report[:successes]
    assert_equal 0, report[:failures_count]
  end

  # ── detect_duration_outliers ──

  test "detect_duration_outliers flags tasks running over 2x median" do
    key = "outlier-test"
    5.times do |i|
      CronLog.create!(task_key: key, started_at: (i + 1).days.ago,
                      status: "success", duration_ms: 100)
    end

    tasks = [{ cron_key: key, last_duration_ms: 250 }]
    outliers = @service.send(:detect_duration_outliers, tasks)
    assert_equal 1, outliers.size
  end

  test "detect_duration_outliers ignores tasks within normal range" do
    key = "normal-test"
    5.times do |i|
      CronLog.create!(task_key: key, started_at: (i + 1).days.ago,
                      status: "success", duration_ms: 100)
    end

    tasks = [{ cron_key: key, last_duration_ms: 150 }]
    outliers = @service.send(:detect_duration_outliers, tasks)
    assert_empty outliers
  end

  test "detect_duration_outliers requires 3+ data points" do
    key = "sparse-test"
    2.times do |i|
      CronLog.create!(task_key: key, started_at: (i + 1).days.ago,
                      status: "success", duration_ms: 100)
    end

    tasks = [{ cron_key: key, last_duration_ms: 500 }]
    outliers = @service.send(:detect_duration_outliers, tasks)
    assert_empty outliers
  end
end
