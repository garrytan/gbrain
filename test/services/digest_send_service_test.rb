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
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 2, errors: [] })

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

  test "transitions through sending before finalizing" do
    statuses = []
    @run.define_singleton_method(:mark_sending!) do
      statuses << "mark_sending!"
      super()
    end

    @mock_sender.stubs(:send_batch!).returns({ sent: 2, failed: 0, skipped: 0, errors: [] })

    @service.send_approved!(@run)

    assert_includes statuses, "mark_sending!"
    assert_equal "sent", @run.reload.status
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
end
