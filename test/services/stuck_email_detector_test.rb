require "test_helper"

class StuckEmailDetectorTest < ActiveSupport::TestCase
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

  test "marks email stuck in generating as failed and increments skipped_count" do
    run = digest_runs(:generating_run)
    email = user_emails(:pending_email)
    email.update!(status: "generating", digest_run_id: run.id, updated_at: 16.minutes.ago)
    initial_skipped = run.skipped_count

    results = @detector.detect_and_recover!

    assert_operator results[:emails_recovered], :>=, 1
    email.reload
    assert_equal "failed", email.status
    assert_includes email.error_message, "Stuck in generating"

    run.reload
    assert_equal initial_skipped + 1, run.skipped_count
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
    assert_equal 1, run.skipped_count
    assert_equal "ready_for_review", run.status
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
  end
end
