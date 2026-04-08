require "test_helper"

class StuckEmailDetectorTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @detector = StuckEmailDetector.new
  end

  # ─── DigestRun recovery ─────────────────────────────────────────

  test "marks stuck digest run as failed" do
    run = digest_runs(:sent_run)
    run.update!(status: "sending", updated_at: 31.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    run.reload
    assert_equal "failed", run.status
  end

  test "ignores digest run still within threshold" do
    run = digest_runs(:sent_run)
    run.update!(status: "sending", updated_at: 10.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
    run.reload
    assert_equal "sending", run.status
  end

  test "ignores digest runs not in sending status" do
    run = digest_runs(:sent_run)
    assert_not_equal "sending", run.status

    results = @detector.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
  end

  # ─── UserEmail recovery ─────────────────────────────────────────

  test "marks stuck email as sent when delivery event exists" do
    email = user_emails(:approved_email)
    email.update!(status: "sending", sent_message_id: "re_test_123", updated_at: 11.minutes.ago)

    # Create a delivery event proving it was actually sent
    EmailEvent.create!(
      resend_email_id: "re_test_123",
      event_type: "delivered",
      email_address: email.user.email_address
    )

    results = @detector.detect_and_recover!

    assert_equal 1, results[:emails_recovered]
    email.reload
    assert_equal "sent", email.status
  end

  test "marks stuck email as failed when no delivery event exists" do
    email = user_emails(:approved_email)
    email.update!(status: "sending", sent_message_id: "re_no_delivery", updated_at: 11.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:emails_recovered]
    email.reload
    assert_equal "failed", email.status
    assert_includes email.error_message, "Stuck in sending"
  end

  test "marks stuck email as failed when no sent_message_id" do
    email = user_emails(:approved_email)
    email.update!(status: "sending", sent_message_id: nil, updated_at: 11.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:emails_recovered]
    email.reload
    assert_equal "failed", email.status
  end

  test "ignores emails still within threshold" do
    email = user_emails(:approved_email)
    email.update!(status: "sending", updated_at: 5.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 0, results[:emails_recovered]
    email.reload
    assert_equal "sending", email.status
  end

  # ─── Generating email recovery ──────────────────────────────────

  test "marks email stuck in generating as failed and increments failed_count" do
    run = digest_runs(:generating_run)
    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)
    initial_failed = run.failed_count

    results = @detector.detect_and_recover!

    assert_operator results[:emails_recovered], :>=, 1
    email.reload
    assert_equal "failed", email.status
    assert_includes email.error_message, "Stuck in generating"

    run.reload
    assert_equal initial_failed + 1, run.failed_count
  end

  test "ignores generating email still within threshold" do
    email = user_emails(:pending_email)
    email.update!(status: "generating", updated_at: 5.minutes.ago)

    results = @detector.detect_and_recover!

    email.reload
    assert_equal "generating", email.status
  end

  # ─── Generating run recovery ───────────────────────────────────

  test "transitions generating run to ready_for_review when counters complete" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", total_count: 3, generated_count: 3, skipped_count: 0, updated_at: 61.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    run.reload
    assert_equal "ready_for_review", run.status
  end

  test "marks generating run as failed when counters incomplete" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", total_count: 3, generated_count: 1, skipped_count: 0, updated_at: 61.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    run.reload
    assert_equal "failed", run.status
  end

  test "ignores generating run still within threshold" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", updated_at: 30.minutes.ago)

    results = @detector.detect_and_recover!

    run.reload
    assert_equal "generating", run.status
  end

  test "proportional timeout scales with user count" do
    run = digest_runs(:generating_run)
    # 2000 users → 60 min base + ceil(2000/50)=40 min = 100 min threshold
    run.update!(status: "generating", total_count: 2000, updated_at: 90.minutes.ago)

    results = @detector.detect_and_recover!

    run.reload
    assert_equal "generating", run.status, "Run with 2000 users should not timeout at 90 min"

    # Now push past the threshold
    run.update!(updated_at: 101.minutes.ago)
    @detector.detect_and_recover!
    run.reload
    assert_equal "failed", run.status
  end

  test "proportional timeout caps at 180 minutes" do
    run = digest_runs(:generating_run)
    # 10000 users → would be 60+200=260 min, capped at 180
    run.update!(status: "generating", total_count: 10000, updated_at: 175.minutes.ago)

    @detector.detect_and_recover!
    run.reload
    assert_equal "generating", run.status

    run.update!(updated_at: 181.minutes.ago)
    @detector.detect_and_recover!
    run.reload
    assert_equal "failed", run.status
  end

  test "sweep-before-fail recovers run that has all emails complete" do
    run = digest_runs(:generating_run)
    # 1 user, email stuck in generating for >15 min
    run.update!(status: "generating", total_count: 1, generated_count: 0, skipped_count: 0, failed_count: 0, updated_at: 61.minutes.ago)

    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)

    @detector.detect_and_recover!
    run.reload

    # sweep_stale_generating_emails! should have swept the email and transitioned to ready_for_review
    assert_equal "ready_for_review", run.status
    assert_equal 1, run.failed_count
  end

  # ─── Integration: email recovery triggers run transition ───────

  test "recovers stuck generating email and transitions parent run in one pass" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", total_count: 1, generated_count: 0, skipped_count: 0, updated_at: 20.minutes.ago)

    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:emails_recovered]

    email.reload
    assert_equal "failed", email.status

    run.reload
    assert_equal 1, run.failed_count
    assert_equal "ready_for_review", run.status
  end

  # ─── Orphaned pending email recovery ────────────────────────────

  test "re-enqueues orphaned pending emails on recent active runs" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", created_at: 2.hours.ago, total_count: 2, generated_count: 0)

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 20.minutes.ago)

    assert_enqueued_with(job: UserEmailGenerationJob, args: [email.id]) do
      results = @detector.detect_and_recover!
      assert_operator results[:emails_recovered], :>=, 1
    end

    email.reload
    assert_equal "generating", email.status, "Should be atomically claimed as generating"
  end

  test "re-enqueues orphaned pending emails and transitions failed run back to generating preserving failed_count" do
    run = digest_runs(:generating_run)
    run.update!(status: "failed", created_at: 2.hours.ago, total_count: 3, generated_count: 1,
                failed_count: 2, error_message: "Stuck in generating (auto-recovered)")

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 20.minutes.ago)

    assert_enqueued_with(job: UserEmailGenerationJob, args: [email.id]) do
      @detector.detect_and_recover!
    end

    run.reload
    assert_equal "generating", run.status
    assert_nil run.error_message
    assert_equal 2, run.failed_count, "failed_count should be preserved — pending emails were never counted as failures"
  end

  test "ignores pending emails under threshold" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", created_at: 1.hour.ago)

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 5.minutes.ago)

    assert_no_enqueued_jobs(only: UserEmailGenerationJob) do
      @detector.detect_and_recover!
    end
  end

  test "ignores pending emails on old runs (>24h)" do
    run = digest_runs(:generating_run)
    run.update!(status: "failed", created_at: 2.days.ago)

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 2.days.ago)

    assert_no_enqueued_jobs(only: UserEmailGenerationJob) do
      @detector.detect_and_recover!
    end
  end

  test "ignores pending emails on archived runs" do
    run = digest_runs(:archived_run)
    run.update!(status: "failed", created_at: 2.hours.ago)

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 20.minutes.ago)

    assert_no_enqueued_jobs(only: UserEmailGenerationJob) do
      @detector.detect_and_recover!
    end
  end

  test "skips pending emails that already have a SolidQueue job (not orphaned, just slow)" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", created_at: 2.hours.ago, total_count: 2, generated_count: 0)

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 20.minutes.ago)

    # Stub the job existence check to simulate a queued job for this email
    original = @detector.method(:job_exists_for?)
    @detector.define_singleton_method(:job_exists_for?) { |_job_class, _email_id| true }

    assert_no_enqueued_jobs(only: UserEmailGenerationJob) do
      @detector.detect_and_recover!
    end

    @detector.define_singleton_method(:job_exists_for?, original)

    email.reload
    assert_equal "pending", email.status, "Should remain pending — job exists, not orphaned"
  end

  test "ignores pending emails on sent or ready_for_review runs" do
    run = digest_runs(:sent_run)
    run.update!(created_at: 2.hours.ago)

    # Use an existing email on this run rather than moving one (unique constraint)
    email = user_emails(:approved_email)
    email.update!(status: "pending", updated_at: 20.minutes.ago)

    assert_no_enqueued_jobs(only: UserEmailGenerationJob) do
      @detector.detect_and_recover!
    end
  end

  # ─── Event email orphan recovery ─────────────────────────────

  test "re-enqueues orphaned pending event emails on recent active event runs" do
    run = event_email_runs(:generating_event_run)
    run.update!(status: "generating", created_at: 2.hours.ago)

    email = UserEmail.create!(
      event_email_run: run, user: users(:verified_user),
      email_type: "event_initial_invite", status: "pending",
      membership_status: "active", user_context: {}, post_data: {},
      updated_at: 20.minutes.ago
    )

    assert_enqueued_with(job: EventEmailGenerationJob, args: [email.id]) do
      results = @detector.detect_and_recover!
      assert_operator results[:emails_recovered], :>=, 1
    end

    email.reload
    assert_equal "generating", email.status
  end

  test "transitions failed event email run back to generating on orphan recovery" do
    run = event_email_runs(:generating_event_run)
    run.update!(status: "failed", created_at: 2.hours.ago)

    email = UserEmail.create!(
      event_email_run: run, user: users(:verified_user),
      email_type: "event_initial_invite", status: "pending",
      membership_status: "active", user_context: {}, post_data: {},
      updated_at: 20.minutes.ago
    )

    @detector.detect_and_recover!

    run.reload
    assert_equal "generating", run.status
  end

  # ─── Enqueue failure rollback ──────────────────────────────────

  test "reverts atomic claim if perform_later raises" do
    run = digest_runs(:generating_run)
    run.update!(status: "generating", created_at: 2.hours.ago, total_count: 2, generated_count: 0)

    email = user_emails(:pending_email)
    email.update!(status: "pending", digest_run_id: run.id, updated_at: 20.minutes.ago)

    # Simulate enqueue failure
    UserEmailGenerationJob.stubs(:perform_later).raises(RuntimeError, "Queue unavailable")

    results = @detector.detect_and_recover!
    assert_equal 0, results[:emails_recovered]

    email.reload
    assert_equal "pending", email.status, "Should revert to pending so next pass can retry"
  ensure
    UserEmailGenerationJob.unstub(:perform_later)
  end

  # ─── Combined ──────────────────────────────────────────────────

  test "recovers both stuck runs and emails in one pass" do
    run = digest_runs(:sent_run)
    run.update!(status: "sending", updated_at: 31.minutes.ago)

    email = user_emails(:approved_email)
    email.update!(status: "sending", sent_message_id: nil, updated_at: 11.minutes.ago)

    results = @detector.detect_and_recover!

    assert_equal 1, results[:runs_recovered]
    assert_equal 1, results[:emails_recovered]
  end

  test "returns zeros when nothing is stuck" do
    results = @detector.detect_and_recover!

    assert_equal 0, results[:runs_recovered]
    assert_equal 0, results[:emails_recovered]
    assert_equal 0, results[:runs_archived]
  end

  # ─── Auto-archive stale runs ───────────────────────────────────

  test "archives digest runs older than 7 days that were never sent" do
    run = digest_runs(:ready_for_review_run)
    run.update!(created_at: 8.days.ago)

    results = @detector.detect_and_recover!

    assert_operator results[:runs_archived], :>=, 1
    run.reload
    assert run.deleted?, "Run should be soft-deleted"
  end

  test "archives event email runs older than 7 days that were never sent" do
    run = event_email_runs(:ready_event_run)
    run.update!(created_at: 8.days.ago)

    results = @detector.detect_and_recover!

    assert_operator results[:runs_archived], :>=, 1
    run.reload
    assert run.deleted?, "Event email run should be soft-deleted"
  end

  test "does not archive sent runs regardless of age" do
    run = digest_runs(:sent_run)
    run.update!(created_at: 30.days.ago)

    @detector.detect_and_recover!

    run.reload
    assert_not run.deleted?, "Sent runs should never be archived"
  end

  test "does not archive runs less than 7 days old" do
    run = digest_runs(:ready_for_review_run)
    run.update!(created_at: 5.days.ago)

    @detector.detect_and_recover!

    run.reload
    assert_not run.deleted?, "Recent runs should not be archived"
  end

  test "does not double-archive already archived runs" do
    run = digest_runs(:archived_run)
    original_deleted_at = run.deleted_at

    @detector.detect_and_recover!

    run.reload
    assert_equal original_deleted_at, run.deleted_at, "Already archived run should not be touched"
  end
end
