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

  test "mark_sending! sets status" do
    run = digest_runs(:ready_for_review_run)
    run.mark_sending!
    assert_equal "sending", run.status
  end

  test "mark_sent! sets status and timestamp" do
    run = digest_runs(:ready_for_review_run)
    run.mark_sent!
    assert_equal "sent", run.status
    assert_not_nil run.sent_at
  end

  test "mark_failed! sets status" do
    run = digest_runs(:generating_run)
    run.mark_failed!("Something broke")
    assert_equal "failed", run.status
  end

  # ─── Progress helpers ───────────────────────────────────────

  test "generation_progress returns percentage" do
    run = digest_runs(:generating_run)
    # 1 generated + 0 skipped out of 3 total
    assert_equal 33.3, run.generation_progress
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
end
