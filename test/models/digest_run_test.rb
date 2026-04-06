require "test_helper"

class DigestRunTest < ActiveSupport::TestCase
  # ─── Status transitions ─────────────────────────────────────

  test "mark_generating! sets status and timestamp" do
    run = digest_runs(:pending_run)
    run.mark_generating!
    assert_equal "generating", run.status
    assert_not_nil run.generation_started_at
  end

  test "mark_ready_for_review! sets status and timestamp" do
    run = digest_runs(:generating_run)
    run.mark_ready_for_review!
    assert_equal "ready_for_review", run.status
    assert_not_nil run.generation_completed_at
  end

  test "mark_sent! sets status and timestamp" do
    run = digest_runs(:ready_for_review_run)
    run.mark_sent!
    assert_equal "sent", run.status
    assert_not_nil run.sent_at
  end

  test "mark_failed! stores error in error_message column" do
    run = digest_runs(:generating_run)
    run.mark_failed!("Something broke")
    assert_equal "failed", run.status
    assert_equal "Something broke", run.error_message
  end

  test "mark_failed! does not modify special_instructions" do
    run = digest_runs(:generating_run)
    run.update!(special_instructions: "Focus on housing")
    run.mark_failed!("Something broke")
    assert_equal "Focus on housing", run.special_instructions
    assert_equal "Something broke", run.error_message
  end

  test "mark_failed! aggregates most common child email error when no explicit error given" do
    run = digest_runs(:generating_run)
    email1 = user_emails(:pending_email)
    email1.update!(digest_run_id: run.id, status: "failed", error_message: "Anthropic::APIError: rate_limit")
    email2 = run.user_emails.create!(
      user: users(:regular_user),
      email_type: "digest",
      status: "failed",
      error_message: "Anthropic::APIError: rate_limit"
    )

    run.mark_failed!
    assert_equal "failed", run.status
    assert_includes run.error_message, "Anthropic::APIError: rate_limit"
  end

  # ─── Atomic claim ──────────────────────────────────────────

  test "claim_for_sending! returns true and transitions to sending" do
    run = digest_runs(:ready_for_review_run)
    assert run.claim_for_sending!
    assert_equal "sending", run.status
  end

  test "claim_for_sending! returns false when status is already sending" do
    run = digest_runs(:ready_for_review_run)
    run.update!(status: "sending")
    refute run.claim_for_sending!
  end

  test "claim_for_sending! returns false when status is sent" do
    run = digest_runs(:ready_for_review_run)
    run.update!(status: "sent", sent_at: Time.current)
    refute run.claim_for_sending!
  end

  test "claim_for_sending! returns false when status is pending" do
    run = digest_runs(:pending_run)
    refute run.claim_for_sending!
  end

  test "claim_for_sending! only one of two concurrent callers wins" do
    run = digest_runs(:ready_for_review_run)

    # Simulate concurrency: both callers load the same record
    run_copy = DigestRun.find(run.id)

    first = run.claim_for_sending!
    second = run_copy.claim_for_sending!

    assert first, "First caller should win"
    refute second, "Second caller should lose"
    assert_equal "sending", run.reload.status
  end

  # ─── Progress helpers ───────────────────────────────────────

  test "generation_progress returns percentage" do
    run = digest_runs(:generating_run)
    # 1 generated + 0 skipped out of 3 total
    assert_equal 33.3, run.generation_progress
  end

  test "generation_progress includes failed_count" do
    run = DigestRun.new(total_count: 10, generated_count: 3, skipped_count: 2, failed_count: 5)
    assert_equal 100.0, run.generation_progress
  end

  test "generation_progress returns 0 when total is zero" do
    run = digest_runs(:pending_run)
    assert_equal 0, run.generation_progress
  end

  test "approval_progress returns percentage" do
    run = DigestRun.new(total_count: 10, approved_count: 5)
    assert_equal 50.0, run.approval_progress
  end

  test "generation_complete? is true when all processed" do
    run = DigestRun.new(total_count: 5, generated_count: 3, skipped_count: 2)
    assert run.generation_complete?
  end

  test "generation_complete? includes failed_count" do
    run = DigestRun.new(total_count: 5, generated_count: 2, skipped_count: 1, failed_count: 2)
    assert run.generation_complete?
  end

  test "generation_complete? is false when not all processed" do
    run = digest_runs(:generating_run)
    refute run.generation_complete?
  end

  # ─── Validations ────────────────────────────────────────────

  test "validates frequency inclusion" do
    run = DigestRun.new(frequency: "hourly", status: "pending")
    refute run.valid?
    assert_includes run.errors[:frequency], "is not included in the list"
  end

  test "validates status inclusion" do
    run = DigestRun.new(frequency: "weekly", status: "invalid")
    refute run.valid?
    assert_includes run.errors[:status], "is not included in the list"
  end

  # ─── Scopes ─────────────────────────────────────────────────

  test "recent scope orders by created_at desc" do
    runs = DigestRun.recent
    assert runs.first.created_at >= runs.last.created_at
  end

  test "by_status scope filters correctly" do
    sent = DigestRun.by_status("sent")
    assert sent.all? { |r| r.status == "sent" }
  end

  # ─── Associations ───────────────────────────────────────────

  test "has_many digest_emails" do
    run = digest_runs(:ready_for_review_run)
    assert_respond_to run, :digest_emails
  end

  # ─── Soft delete ───────────────────────────────────────────

  test "soft_delete! sets deleted_at and deleted? returns true" do
    run = digest_runs(:pending_run)
    assert_not run.deleted?

    run.soft_delete!
    assert run.deleted?
    assert_not_nil run.deleted_at
  end

  test "restore! clears deleted_at and deleted? returns false" do
    run = digest_runs(:archived_run)
    assert run.deleted?

    run.restore!
    refute run.deleted?
    assert_nil run.deleted_at
  end

  test "not_deleted scope excludes soft-deleted runs" do
    not_deleted = DigestRun.not_deleted
    assert not_deleted.none?(&:deleted?)
    assert_not_includes not_deleted, digest_runs(:archived_run)
  end

  test "deleted scope includes only soft-deleted runs" do
    deleted = DigestRun.deleted
    assert deleted.all?(&:deleted?)
    assert_includes deleted, digest_runs(:archived_run)
  end

  # ─── Pause / Resume ──────────────────────────────────────

  test "pause! sets status to paused" do
    run = digest_runs(:generating_run)
    run.pause!
    assert_equal "paused", run.status
  end

  test "pause! calls discard_pending_jobs!" do
    run = digest_runs(:generating_run)
    # Stub the private method to verify it's called — SQ tables live in queue DB, not test DB
    called = false
    run.define_singleton_method(:discard_pending_jobs!) { called = true }

    run.pause!
    assert called, "Expected discard_pending_jobs! to be called on pause"
    assert_equal "paused", run.status
  end

  test "discard_pending_jobs! is a no-op when no pending emails" do
    run = digest_runs(:generating_run)
    # No pending emails for this run — method returns early before touching SQ
    run.send(:discard_pending_jobs!)
    # No error = success (no SQ tables touched)
  end

  test "resume! re-enqueues pending emails" do
    run = digest_runs(:generating_run)
    run.update!(status: "paused", total_count: 2, generated_count: 1, skipped_count: 0)
    email = user_emails(:pending_email)
    email.update!(digest_run_id: run.id, status: "pending")

    # Verify perform_later is called for the pending email
    UserEmailGenerationJob.expects(:perform_later).with(email.id)

    run.resume!
    assert_equal "generating", run.status
  end

  test "pause! raises if not generating" do
    run = digest_runs(:sent_run)
    assert_raises(RuntimeError) { run.pause! }
  end

  test "resume! sets status to generating and re-enqueues pending emails" do
    run = digest_runs(:generating_run)
    run.update!(status: "paused")
    email = user_emails(:pending_email)
    email.update!(digest_run_id: run.id, status: "pending")

    run.resume!
    assert_equal "generating", run.status
  end

  test "resume! raises if not paused" do
    run = digest_runs(:generating_run)
    assert_raises(RuntimeError) { run.resume! }
  end

  test "resume! transitions to ready_for_review if all emails done" do
    run = digest_runs(:generating_run)
    run.update!(status: "paused", total_count: 1, generated_count: 1, skipped_count: 0)
    run.resume!
    assert_equal "ready_for_review", run.reload.status
  end

  # ─── Stale email sweep ──────────────────────────────────────

  test "sweep_stale_generating_emails! marks stale emails as failed and increments failed_count" do
    run = digest_runs(:generating_run)
    run.update!(total_count: 3, generated_count: 1, skipped_count: 0, failed_count: 0)

    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)

    swept = run.sweep_stale_generating_emails!

    assert_equal 1, swept
    email.reload
    assert_equal "failed", email.status
    assert_includes email.error_message, "Timed out"

    run.reload
    assert_equal 1, run.failed_count
    assert_equal 0, run.skipped_count
    assert_equal "generating", run.status  # one more pending email remains
  end

  test "sweep_stale_generating_emails! transitions run to ready_for_review when complete" do
    run = digest_runs(:generating_run)
    run.update!(total_count: 1, generated_count: 0, skipped_count: 0, failed_count: 0)

    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)

    run.sweep_stale_generating_emails!

    run.reload
    assert_equal "ready_for_review", run.status
    assert_equal 1, run.failed_count
  end

  test "sweep_stale_generating_emails! ignores emails within threshold" do
    run = digest_runs(:generating_run)

    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 5.minutes.ago)

    swept = run.sweep_stale_generating_emails!

    assert_equal 0, swept
    email.reload
    assert_equal "generating", email.status
  end

  test "sweep_stale_generating_emails! uses atomic WHERE to prevent race" do
    run = digest_runs(:generating_run)
    run.update!(total_count: 2, generated_count: 1, skipped_count: 0)

    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)

    # Simulate the job completing between detection and update by changing status first
    UserEmail.where(id: email.id).update_all(status: "generated")

    swept = run.sweep_stale_generating_emails!

    # Atomic WHERE should find 0 rows since status is no longer "generating"
    assert_equal 0, swept
    email.reload
    assert_equal "generated", email.status

    run.reload
    assert_equal 0, run.failed_count
  end

  test "sweep_stale_generating_emails! returns 0 when run is not generating" do
    run = digest_runs(:ready_for_review_run)
    assert_equal 0, run.sweep_stale_generating_emails!
  end

  test "sweep_stale_generating_emails! returns 0 when no stale emails exist" do
    run = digest_runs(:generating_run)
    assert_equal 0, run.sweep_stale_generating_emails!
  end
end
