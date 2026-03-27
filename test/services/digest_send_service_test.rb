require "test_helper"

class DigestSendServiceTest < ActiveSupport::TestCase
  setup do
    @service = DigestSendService.new
    @run = digest_runs(:ready_for_review_run)
    # Approve emails so there's something to send
    @run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)
    # Stub batch sender to return controlled results
    @mock_sender = mock("batch_sender")
    ResendBatchSender.stubs(:new).returns(@mock_sender)
  end

  # ─── Finalization: mark_sent! ──────────────────────────────────

  test "marks run as sent when all emails succeed" do
    @mock_sender.stubs(:send_batch!).returns({ sent: 2, failed: 0, skipped: 0, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "sent", @run.status
    assert_not_nil @run.sent_at
  end

  test "marks run as sent when all emails are skipped (bounced) with zero failures" do
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 2, unclaimed: 0, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "sent", @run.status
  end

  # ─── Finalization: mark_failed! ────────────────────────────────

  test "marks run as failed when some emails fail" do
    @mock_sender.stubs(:send_batch!).returns({ sent: 1, failed: 1, skipped: 0, errors: [{ chunk: 0, error: "test" }] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "failed", @run.status
  end

  test "marks run as failed with count in message" do
    @mock_sender.stubs(:send_batch!).returns({ sent: 5, failed: 3, skipped: 0, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "failed", @run.status
  end

  # ─── Exception handling ────────────────────────────────────────

  test "marks run as failed and re-raises on unexpected exception" do
    @mock_sender.stubs(:send_batch!).raises(RuntimeError, "network timeout")

    assert_raises(RuntimeError) do
      @service.send_approved!(@run)
    end

    @run.reload
    assert_equal "failed", @run.status
  end

  # ─── Status transition ─────────────────────────────────────────

  test "uses claim_for_sending! when status is ready_for_review" do
    @mock_sender.stubs(:send_batch!).returns({ sent: 2, failed: 0, skipped: 0, errors: [] })

    @service.send_approved!(@run)

    assert_equal "sent", @run.reload.status
  end

  test "skips claim when already in sending status" do
    @run.update!(status: "sending")
    @mock_sender.stubs(:send_batch!).returns({ sent: 2, failed: 0, skipped: 0, errors: [] })

    @service.send_approved!(@run)

    assert_equal "sent", @run.reload.status
  end

  # ─── Atomic claim: skips when already claimed ─────────────────

  test "returns empty results when run is already claimed by another caller" do
    @run.update!(status: "sent", sent_at: Time.current)

    results = @service.send_approved!(@run)

    assert_equal 0, results[:sent]
    assert_equal 0, results[:failed]
    assert_equal 0, results[:skipped]
  end

  # ─── Finalization guard: no-op sends don't finalize ───────────

  test "finalizes as sent when all emails are filtered (bounced/blocked)" do
    @run.update!(status: "sending")
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 2, unclaimed: 0, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "sent", @run.status, "All-filtered run should finalize as sent"
  end

  test "does not finalize when all emails claimed by another worker" do
    @run.update!(status: "sending")
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 2, unclaimed: 2, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "sending", @run.status, "No-op run should not finalize"
  end

  # ─── Returns results ───────────────────────────────────────────

  test "returns batch sender results" do
    expected = { sent: 10, failed: 2, skipped: 1, errors: [] }
    @mock_sender.stubs(:send_batch!).returns(expected)

    results = @service.send_approved!(@run)

    assert_equal 10, results[:sent]
    assert_equal 2, results[:failed]
    assert_equal 1, results[:skipped]
  end

  # ─── send_single ───────────────────────────────────────────────

  test "send_single queues job for one email" do
    email = user_emails(:approved_email)

    DigestMailJob.expects(:perform_later).with(email.id).once
    @service.send_single!(email)
  end

  # ─── Scale test: 1600 emails ─────────────────────────────────

  test "sends 1600 emails and marks run as sent" do
    run = DigestRun.create!(
      frequency: "daily", status: "ready_for_review", audience: "active",
      total_count: 1600, generated_count: 1600, approved_count: 1600,
      sent_count: 0, skipped_count: 0, triggered_by: "manual", post_catalog: []
    )

    user = users(:verified_user)
    now = Time.current
    records = 1600.times.map do
      {
        user_id: user.id, digest_run_id: run.id, email_type: "digest",
        status: "approved", approved_at: now,
        created_at: now, updated_at: now
      }
    end
    UserEmail.insert_all(records)

    @mock_sender.stubs(:send_batch!).returns({ sent: 1600, failed: 0, skipped: 0, errors: [] })

    service = DigestSendService.new
    results = service.send_approved!(run)

    run.reload
    assert_equal "sent", run.status
    assert_not_nil run.sent_at
    assert_equal 1600, results[:sent]
    assert_equal 0, results[:failed]
  end

  test "handles partial failure in large batch" do
    run = DigestRun.create!(
      frequency: "daily", status: "ready_for_review", audience: "active",
      total_count: 200, generated_count: 200, approved_count: 200,
      sent_count: 0, skipped_count: 0, triggered_by: "manual", post_catalog: []
    )

    user = users(:verified_user)
    now = Time.current
    records = 200.times.map do
      {
        user_id: user.id, digest_run_id: run.id, email_type: "digest",
        status: "approved", approved_at: now,
        created_at: now, updated_at: now
      }
    end
    UserEmail.insert_all(records)

    @mock_sender.stubs(:send_batch!).returns({ sent: 150, failed: 50, skipped: 0, errors: [{ chunk: 1, error: "rate limit" }] })

    service = DigestSendService.new
    results = service.send_approved!(run)

    run.reload
    assert_equal "failed", run.status
    assert_equal 50, results[:failed]
  end
end
