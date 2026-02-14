require "test_helper"

class DigestSendJobTest < ActiveSupport::TestCase
  setup do
    stub_digest_writer_response(
      subject: "Test Subject",
      body: "Hi there\n\n-Garry"
    )
  end

  test "skips when no ready_for_review runs exist" do
    DigestRun.where(status: "ready_for_review").update_all(status: "sent")

    DigestSendService.any_instance.expects(:send_approved!).never

    DigestSendJob.perform_now
  end

  test "finds most recent ready_for_review run" do
    run = digest_runs(:ready_for_review_run)

    DigestSendService.any_instance.expects(:send_approved!).with(run).once

    DigestSendJob.perform_now
  end

  test "auto-approves generated emails before sending" do
    run = digest_runs(:ready_for_review_run)
    generated_email = digest_emails(:generated_email)
    assert_equal "generated", generated_email.status

    DigestSendService.any_instance.stubs(:send_approved!)

    DigestSendJob.perform_now

    generated_email.reload
    assert_equal "approved", generated_email.status
    assert_not_nil generated_email.approved_at
  end

  test "updates approved_count on run after auto-approve" do
    run = digest_runs(:ready_for_review_run)

    DigestSendService.any_instance.stubs(:send_approved!)

    DigestSendJob.perform_now

    run.reload
    assert run.approved_count > 0
  end

  test "does not auto-approve if no generated emails" do
    run = digest_runs(:ready_for_review_run)
    # Move all generated emails to approved already
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    DigestSendService.any_instance.expects(:send_approved!).with(run).once

    DigestSendJob.perform_now
  end
end
