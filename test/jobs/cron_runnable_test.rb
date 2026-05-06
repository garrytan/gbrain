# frozen_string_literal: true

require "test_helper"

# Test job that includes CronRunnable
class TestCronJob < ApplicationJob
  include CronRunnable
  self.priority = Priority::Admin::Scheduled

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

# Test job that forwards keyword args through CronRunnable.
# Guards against regression of Ruby 3.0+ keyword argument separation bug
# that caused NewsScanJob to fail for 5+ days with:
#   ArgumentError: wrong number of arguments (given 1, expected 0)
class TestCronJobWithKwargs < ApplicationJob
  include CronRunnable
  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "test-cron-kwargs"
  CRON_MONITOR_INTERVAL = 60

  attr_reader :received_mode

  def perform(mode: "default")
    perform_with_cron_tracking(mode: mode)
  end

  def perform_cron(mode: "default")
    @received_mode = mode
    Rails.logger.info "[TestCronJobWithKwargs] mode=#{mode}"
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

  test "forwards keyword arguments through perform_with_cron_tracking" do
    job = TestCronJobWithKwargs.new
    job.perform(mode: "custom")

    assert_equal 1, CronLog.count
    log = CronLog.last
    assert_equal "test-cron-kwargs", log.task_key
    assert_equal "success", log.status
    assert_equal "custom", job.received_mode
  end

  test "keyword args use defaults when called with no args" do
    job = TestCronJobWithKwargs.new
    job.perform

    assert_equal 1, CronLog.count
    assert_equal "success", CronLog.last.status
    assert_equal "default", job.received_mode
  end

  test "dynamic cron_task_key override creates CronLog with custom key" do
    DigestGenerationService.any_instance.stubs(:generate!).returns(true)

    # DigestGenerationJob#perform requires `newsroom_slug:` (it sets
    # Current.newsroom for the duration so the service has a scope).
    # This test uses the digest job as a convenient CronRunnable fixture;
    # passing the GL slug satisfies the contract without exercising real
    # digest behavior (the service's #generate! is stubbed above).
    DigestGenerationJob.perform_now("daily", "cron", newsroom_slug: "garrys-list")
    DigestGenerationJob.perform_now("weekly", "cron", newsroom_slug: "garrys-list")

    assert_equal 2, CronLog.count
    keys = CronLog.pluck(:task_key).sort
    assert_equal ["daily-digest-generation", "weekly-digest-generation"], keys
  end
end
