require "test_helper"

class EventEmailRunSendServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @service = EventEmailRunSendService.new
    @event = events(:launch_party)

    # Create a dedicated run for this test to avoid row lock contention
    # with the 24+ other test files that use the shared ready_event_run fixture.
    # The shared fixture caused deadlocks when parallel workers all tried to
    # UPDATE the same row via claim_for_sending!/mark_sent!.
    @run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      approved_count: 0,
      sent_count: 0,
      skipped_count: 0,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    # Create approved user_emails on this run
    @user_email = UserEmail.create!(
      event_email_run: @run,
      event_invitation: event_invitations(:verified_user_launch),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "You're invited to Launch Party",
      generated_body: "Hi Verified - come to the party.\n\n-Garry",
      final_subject: "You're invited to Launch Party",
      final_body: "Hi Verified - come to the party.\n\n-Garry",
      user_context: {},
      post_data: {},
      approved_at: 1.hour.ago
    )

    # Default stub: successful batch send
    @mock_sender = mock("batch_sender")
    @mock_sender.stubs(:send_batch!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })
    ResendBatchSender.stubs(:new).returns(@mock_sender)
  end

  # ─── send_approved! marks run sent on success ─────────────

  test "send_approved! marks run sent when all emails succeed" do
    @service.send_approved!(@run)

    @run.reload
    assert_equal "sent", @run.status
    assert_not_nil @run.sent_at
  end

  # ─── send_approved! marks run failed on partial failure ───

  test "send_approved! marks run failed on partial failure" do
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 1, skipped: 0, errors: [{ chunk: 0, error: "timeout" }] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "failed", @run.status
  end

  # ─── send_approved! delegates to ResendBatchSender ────────

  test "send_approved! delegates to ResendBatchSender with correct args" do
    @mock_sender.expects(:send_batch!).with do |emails, **opts|
      emails.to_a.map(&:id) == [@user_email.id] &&
        opts[:mailer_method].is_a?(Proc) &&
        opts[:on_sent].is_a?(Proc)
    end.returns({ sent: 1, failed: 0, skipped: 0, errors: [] })

    @service.send_approved!(@run)
  end

  # ─── send_approved! marks failed + re-raises on exception ─

  test "send_approved! marks failed and re-raises on exception" do
    @mock_sender.stubs(:send_batch!).raises(RuntimeError, "Connection refused")

    assert_raises(RuntimeError, "Connection refused") do
      @service.send_approved!(@run)
    end

    @run.reload
    assert_equal "failed", @run.status
  end

  # ─── send_approved! returns batch results ─────────────────

  test "send_approved! returns batch results hash" do
    expected = { sent: 1, failed: 0, skipped: 0, errors: [] }
    @mock_sender.stubs(:send_batch!).returns(expected)

    results = @service.send_approved!(@run)

    assert_equal 1, results[:sent]
    assert_equal 0, results[:failed]
    assert_equal 0, results[:skipped]
  end

  # ─── Atomic claim: skips when already claimed ─────────────

  test "send_approved! returns empty when run already claimed" do
    @run.update!(status: "sent", sent_at: Time.current)

    results = @service.send_approved!(@run)

    assert_equal 0, results[:sent]
    assert_equal 0, results[:failed]
  end

  # ─── Finalization guard ──────────────────────────────────────

  test "does not finalize when all emails claimed by another worker" do
    @run.update!(status: "sending")
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 1, unclaimed: 1, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "sending", @run.status
  end

  test "finalizes as sent when all emails filtered (bounced)" do
    @run.update!(status: "sending")
    @mock_sender.stubs(:send_batch!).returns({ sent: 0, failed: 0, skipped: 1, unclaimed: 0, errors: [] })

    @service.send_approved!(@run)

    @run.reload
    assert_equal "sent", @run.status
  end

  # ─── send_single! enqueues EventEmailMailJob ──────────────

  test "send_single! enqueues EventEmailMailJob" do
    assert_enqueued_with(job: EventEmailMailJob, args: [@user_email.id]) do
      @service.send_single!(@user_email)
    end
  end
end
