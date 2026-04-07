require "test_helper"

class EventEmailRunSendJobTest < ActiveSupport::TestCase
  setup do
    @run = event_email_runs(:ready_event_run)

    # Stub the service so it doesn't actually send
    @mock_service = mock("send_service")
    @mock_service.stubs(:send_approved!).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })
    EventEmailRunSendService.stubs(:new).returns(@mock_service)
  end

  # ─── queue ────────────────────────────────────────────────

  test "uses default queue" do
    assert_equal "default", EventEmailRunSendJob.new.queue_name
  end

  # ─── delegates to EventEmailRunSendService ────────────────

  test "delegates to EventEmailRunSendService" do
    @mock_service.expects(:send_approved!).with(@run).returns({ sent: 1, failed: 0, skipped: 0, errors: [] })

    EventEmailRunSendJob.perform_now(@run.id)
  end

  # ─── does nothing for non-existent run ────────────────────

  test "does nothing for non-existent run" do
    @mock_service.expects(:send_approved!).never

    assert_nothing_raised do
      EventEmailRunSendJob.perform_now(999_999)
    end
  end

  # ─── does nothing for wrong status ────────────────────────

  test "does nothing for run with wrong status" do
    @run.update!(status: "generating")
    @mock_service.expects(:send_approved!).never

    EventEmailRunSendJob.perform_now(@run.id)
  end
end
