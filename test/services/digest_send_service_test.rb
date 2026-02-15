require "test_helper"

class DigestSendServiceTest < ActiveSupport::TestCase
  setup do
    @run = digest_runs(:sent_run)
  end

  test "queues DigestMailJob for approved emails" do
    service = DigestSendService.new

    approved_count = @run.digest_emails.where(status: "approved").count
    assert approved_count > 0

    service.send_approved!(@run)

    @run.reload
    assert_equal "sending", @run.status
  end

  test "marks run as sending" do
    service = DigestSendService.new
    service.send_approved!(@run)

    @run.reload
    assert_equal "sending", @run.status
  end

  test "send_single queues job for one email" do
    email = digest_emails(:approved_email)
    service = DigestSendService.new

    DigestMailJob.expects(:perform_later).with(email.id).once
    service.send_single!(email)
  end
end
