# frozen_string_literal: true

require "test_helper"

# Test job that includes CronRunnable
class TestCronJob < ApplicationJob
  include CronRunnable

  queue_as :low

  CRON_KEY = "test-cron-job"
  CRON_MONITOR_INTERVAL = 60

  attr_accessor :should_fail

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    raise "intentional failure" if should_fail
    Rails.logger.info "[TestCronJob] work done"
  end
end

class CronRunnableTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    CronLog.delete_all
  end

  test "creates CronLog on successful run" do
    TestCronJob.perform_now

    assert_equal 1, CronLog.count
    log = CronLog.last
    assert_equal "test-cron-job", log.task_key
    assert_equal "success", log.status
    assert_not_nil log.started_at
    assert_not_nil log.completed_at
    assert_not_nil log.duration_ms
    assert log.duration_ms >= 0
    assert_nil log.error_message
  end

  test "creates CronLog with error on failure" do
    job = TestCronJob.new
    job.should_fail = true

    assert_raises(RuntimeError) do
      job.perform
    end

    assert_equal 1, CronLog.count
    log = CronLog.last
    assert_equal "test-cron-job", log.task_key
    assert_equal "error", log.status
    assert_not_nil log.completed_at
    assert_match(/RuntimeError: intentional failure/, log.error_message)
  end

  test "sends Sentry check-in on success" do
    Sentry.expects(:initialized?).returns(true).at_least_once
    Sentry.expects(:capture_check_in).with("test-cron-job", :in_progress, anything).returns("checkin-abc")
    Sentry.expects(:capture_check_in).with("test-cron-job", :ok, check_in_id: "checkin-abc")

    TestCronJob.perform_now
  end

  test "sends Sentry error check-in on failure" do
    Sentry.expects(:initialized?).returns(true).at_least_once
    Sentry.expects(:capture_check_in).with("test-cron-job", :in_progress, anything).returns("checkin-xyz")
    Sentry.expects(:capture_check_in).with("test-cron-job", :error, check_in_id: "checkin-xyz")

    job = TestCronJob.new
    job.should_fail = true

    assert_raises(RuntimeError) { job.perform }
  end

  test "handles Sentry not initialized gracefully" do
    Sentry.stubs(:initialized?).returns(false)

    # Should not raise, and should still create CronLog
    TestCronJob.perform_now

    assert_equal 1, CronLog.count
    assert_equal "success", CronLog.last.status
  end
end
