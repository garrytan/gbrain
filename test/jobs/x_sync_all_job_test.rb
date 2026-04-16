# frozen_string_literal: true

require "test_helper"

class XSyncAllJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  test "staggered scheduling queues jobs for all active accounts" do
    accounts = XAccount.active.to_a
    skip "Need at least 2 active XAccount fixtures" if accounts.count < 2

    assert_enqueued_jobs accounts.count, only: XIngestionJob do
      XSyncAllJob.perform_now
    end
  end

  test "logs stagger delay for each account" do
    accounts = XAccount.active.to_a
    skip "Need at least 2 active XAccount fixtures" if accounts.count < 2

    # Rails.logger goes to log file, not stdout - capture from there
    log_output = StringIO.new
    Rails.logger.stubs(:info).with { |msg| log_output.puts(msg); true }

    XSyncAllJob.perform_now

    output = log_output.string

    # First account should have 0s delay
    assert_match(/Queued @\w+ with 0s delay/, output)
    # Second account should have 10s delay
    assert_match(/Queued @\w+ with 10s delay/, output)
    # Summary should mention stagger
    assert_match(/staggered by 10s/, output)
  end

  test "skips inactive accounts" do
    # Deactivate all but one
    active_account = XAccount.active.first
    XAccount.where.not(id: active_account.id).update_all(active: false)

    assert_enqueued_jobs 1, only: XIngestionJob do
      XSyncAllJob.perform_now
    end
  ensure
    XAccount.update_all(active: true)
  end

  test "skips active accounts with no newsroom join" do
    XAccount.create!(username: "orphan_no_join", active: true)
    expected = XAccount.active.joins(:newsroom_x_accounts).distinct.count

    assert_enqueued_jobs expected, only: XIngestionJob do
      XSyncAllJob.perform_now
    end
    refute_includes enqueued_xaccount_ids, XAccount.find_by(username: "orphan_no_join").id
  end

  test "skips accounts whose only join was removed" do
    cayimby = x_accounts(:cayimby)
    NewsroomXAccount.where(x_account: cayimby).destroy_all

    XSyncAllJob.perform_now
    refute_includes enqueued_xaccount_ids, cayimby.id
  end

  def enqueued_xaccount_ids
    enqueued_jobs.select { |j| j["job_class"] == "XIngestionJob" }
      .flat_map { |j| j["arguments"] }
  end

  test "handles empty accounts gracefully" do
    XAccount.update_all(active: false)

    assert_nothing_raised do
      XSyncAllJob.perform_now
    end

    assert_enqueued_jobs 0, only: XIngestionJob
  ensure
    XAccount.update_all(active: true)
  end

  test "reports ok to sentry cron on success" do
    Sentry.expects(:capture_check_in).with("x-sync-hourly", :in_progress, anything).returns("checkin-123")
    Sentry.expects(:capture_check_in).with("x-sync-hourly", :ok, check_in_id: "checkin-123")

    XSyncAllJob.perform_now
  end

  test "reports error to sentry cron on failure" do
    Sentry.expects(:capture_check_in).with("x-sync-hourly", :in_progress, anything).returns("checkin-456")
    Sentry.expects(:capture_check_in).with("x-sync-hourly", :error, check_in_id: "checkin-456")

    XAccount.stubs(:active).raises(StandardError.new("DB error"))

    assert_raises(StandardError) do
      XSyncAllJob.perform_now
    end
  end
end
