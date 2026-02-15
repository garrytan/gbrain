require "test_helper"

class DigestMailJobTest < ActiveSupport::TestCase
  setup do
    @digest_email = digest_emails(:approved_email)
  end

  test "uses bulk queue" do
    assert_equal "bulk", DigestMailJob.new.queue_name
  end

  test "sends email and updates status" do
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: true))

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "sent", @digest_email.status
    assert_not_nil @digest_email.sent_at
  end

  test "updates user last_digest_sent_at" do
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: true))

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.user.reload
    assert_not_nil @digest_email.user.last_digest_sent_at
  end

  test "increments sent_count on run" do
    DigestMailer.expects(:digest).with(@digest_email).returns(mock(deliver_now: true))
    initial_count = @digest_email.digest_run.sent_count

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.digest_run.reload
    assert_equal initial_count + 1, @digest_email.digest_run.sent_count
  end

  test "does nothing for non-existent email" do
    DigestMailer.expects(:digest).never

    assert_nothing_raised do
      DigestMailJob.perform_now(999_999)
    end
  end

  test "does nothing for non-approved email" do
    @digest_email.update!(status: "pending")
    DigestMailer.expects(:digest).never

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "pending", @digest_email.status
  end

  test "handles send failure gracefully" do
    DigestMailer.expects(:digest).with(@digest_email).raises(StandardError, "SMTP error")

    DigestMailJob.perform_now(@digest_email.id)

    @digest_email.reload
    assert_equal "failed", @digest_email.status
    assert_includes @digest_email.error_message, "SMTP error"
  end
end
