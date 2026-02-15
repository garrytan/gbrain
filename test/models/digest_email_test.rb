require "test_helper"

class DigestEmailTest < ActiveSupport::TestCase
  # ─── subject/body methods ───────────────────────────────────

  test "subject returns generated_subject when no final" do
    email = digest_emails(:generated_email)
    assert_equal email.generated_subject, email.subject
  end

  test "subject returns final_subject when present" do
    email = digest_emails(:approved_email)
    assert_equal email.final_subject, email.subject
    assert_not_equal email.generated_subject, email.subject
  end

  test "body returns generated_body when no final" do
    email = digest_emails(:generated_email)
    assert_equal email.generated_body, email.body
  end

  test "body returns final_body when present" do
    email = digest_emails(:approved_email)
    assert_equal email.final_body, email.body
  end

  # ─── edited? ────────────────────────────────────────────────

  test "edited? is false when no final_body" do
    email = digest_emails(:generated_email)
    refute email.edited?
  end

  test "edited? is true when final_body present" do
    email = digest_emails(:approved_email)
    assert email.edited?
  end

  # ─── compute_diff! ──────────────────────────────────────────

  test "compute_diff! generates diff for edited email" do
    email = digest_emails(:approved_email)
    email.compute_diff!
    assert_not_nil email.diff
    assert_includes email.diff, "-"
    assert_includes email.diff, "+"
  end

  test "compute_diff! does nothing when not edited" do
    email = digest_emails(:generated_email)
    email.compute_diff!
    assert_nil email.diff
  end

  # ─── Status transitions ─────────────────────────────────────

  test "mark_generating! sets status" do
    email = digest_emails(:pending_email)
    email.mark_generating!
    assert_equal "generating", email.status
  end

  test "mark_generated! sets status and generated_at" do
    email = digest_emails(:pending_email)
    email.mark_generated!(generated_subject: "Test", generated_body: "Body")
    assert_equal "generated", email.status
    assert_not_nil email.generated_at
    assert_equal "Test", email.generated_subject
  end

  test "mark_approved! sets status and approved_at" do
    email = digest_emails(:generated_email)
    email.mark_approved!
    assert_equal "approved", email.status
    assert_not_nil email.approved_at
  end

  test "mark_sent! sets status and sent_at" do
    email = digest_emails(:approved_email)
    email.mark_sent!
    assert_equal "sent", email.status
    assert_not_nil email.sent_at
  end

  test "mark_skipped! sets status" do
    email = digest_emails(:generated_email)
    email.mark_skipped!
    assert_equal "skipped", email.status
  end

  test "mark_failed! sets status and error_message" do
    email = digest_emails(:pending_email)
    email.mark_failed!("API timeout")
    assert_equal "failed", email.status
    assert_equal "API timeout", email.error_message
  end

  # ─── reset_to_generated! ────────────────────────────────────

  test "reset_to_generated! clears final fields and diff" do
    email = digest_emails(:approved_email)
    email.compute_diff!
    assert email.edited?

    email.reset_to_generated!
    refute email.edited?
    assert_nil email.final_subject
    assert_nil email.final_body
    assert_nil email.diff
  end

  # ─── estimated_cost ──────────────────────────────────────────

  test "estimated_cost calculates from tokens" do
    email = digest_emails(:generated_email)
    cost = email.estimated_cost
    assert_not_nil cost
    assert cost > 0
    # 3500 * 0.25/1M + 500 * 1.25/1M = 0.000875 + 0.000625 = 0.0015
    assert_in_delta 0.0015, cost, 0.0001
  end

  test "estimated_cost returns nil without tokens" do
    email = digest_emails(:pending_email)
    assert_nil email.estimated_cost
  end

  # ─── Validations ────────────────────────────────────────────

  test "validates status inclusion" do
    email = digest_emails(:pending_email)
    email.status = "invalid"
    refute email.valid?
  end

  # ─── Associations ───────────────────────────────────────────

  test "belongs_to digest_run" do
    email = digest_emails(:generated_email)
    assert_instance_of DigestRun, email.digest_run
  end

  test "belongs_to user" do
    email = digest_emails(:generated_email)
    assert_instance_of User, email.user
  end

  test "has_many digest_replies" do
    email = digest_emails(:sent_email)
    assert_respond_to email, :digest_replies
  end
end
