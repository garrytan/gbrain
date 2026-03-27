require "test_helper"

class DigestSendJobTest < ActiveSupport::TestCase
  setup do
    stub_digest_writer_response(
      subject: "Test Subject",
      body: "Hi there\n\n-Garry"
    )
  end

  # ─── Cron path (no run_id) ─────────────────────────────────────

  test "cron: skips when no ready_for_review runs exist" do
    DigestRun.where(status: "ready_for_review").update_all(status: "sent")

    DigestSendService.any_instance.expects(:send_approved!).never

    DigestSendJob.perform_now
  end

  test "cron: finds most recent ready_for_review run" do
    run = digest_runs(:ready_for_review_run)

    DigestSendService.any_instance.expects(:send_approved!).with(run).once

    DigestSendJob.perform_now
  end

  test "cron: auto-approves generated emails before sending" do
    run = digest_runs(:ready_for_review_run)
    generated_email = user_emails(:generated_email)
    assert_equal "generated", generated_email.status

    DigestSendService.any_instance.stubs(:send_approved!)

    DigestSendJob.perform_now

    generated_email.reload
    assert_equal "approved", generated_email.status
    assert_not_nil generated_email.approved_at
  end

  test "cron: updates approved_count on run after auto-approve" do
    run = digest_runs(:ready_for_review_run)

    DigestSendService.any_instance.stubs(:send_approved!)

    DigestSendJob.perform_now

    run.reload
    assert run.approved_count > 0
  end

  test "cron: does not auto-approve if no generated emails" do
    run = digest_runs(:ready_for_review_run)
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    DigestSendService.any_instance.expects(:send_approved!).with(run).once

    DigestSendJob.perform_now
  end

  # ─── Controller path (with run_id) ─────────────────────────────

  test "with run_id: sends the specified run directly" do
    run = digest_runs(:ready_for_review_run)
    # Pre-approve so there are approved emails
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    DigestSendService.any_instance.expects(:send_approved!).with(run).once

    DigestSendJob.perform_now(run.id)
  end

  test "with run_id: does NOT auto-approve generated emails" do
    run = digest_runs(:ready_for_review_run)
    generated_email = user_emails(:generated_email)
    assert_equal "generated", generated_email.status

    DigestSendService.any_instance.stubs(:send_approved!)

    DigestSendJob.perform_now(run.id)

    # Generated email should NOT be auto-approved (controller path, admin approves explicitly)
    generated_email.reload
    assert_equal "generated", generated_email.status
  end

  test "with run_id: raises RecordNotFound for invalid ID" do
    assert_raises(ActiveRecord::RecordNotFound) do
      DigestSendJob.perform_now(999_999)
    end
  end

  test "with run_id: skips when status is already sent" do
    run = digest_runs(:sent_run)
    DigestSendService.any_instance.expects(:send_approved!).never
    DigestSendJob.perform_now(run.id)
  end

  test "with run_id: skips when status is failed" do
    run = digest_runs(:ready_for_review_run)
    run.update!(status: "failed")
    DigestSendService.any_instance.expects(:send_approved!).never
    DigestSendJob.perform_now(run.id)
  end

  # ─── Frequency-scoped cron ─────────────────────────────────────

  test "cron with frequency scopes to that frequency" do
    # The fixture ready_for_review_run is weekly — create a daily one too
    daily_run = DigestRun.create!(
      frequency: "daily", status: "ready_for_review", audience: "active",
      total_count: 1, generated_count: 1, approved_count: 0, sent_count: 0, skipped_count: 0,
      triggered_by: "cron", post_catalog: []
    )

    # Call with frequency: "daily" — should only find the daily run
    DigestSendService.any_instance.expects(:send_approved!).with(daily_run).once

    DigestSendJob.perform_now(nil, "daily")
  end
end
