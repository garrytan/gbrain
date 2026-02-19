require "test_helper"

class WelcomeMailJobTest < ActiveSupport::TestCase
  setup do
    @welcome_email = user_emails(:sending_welcome_email)
    @welcome_email.update!(status: "approved", approved_at: Time.current)
  end

  test "uses low queue" do
    assert_equal "low", WelcomeMailJob.new.queue_name
  end

  test "sends email and marks sent" do
    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: true))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
    assert_not_nil @welcome_email.sent_at
  end

  test "transitions from approved to sending to sent" do
    assert_equal "approved", @welcome_email.status

    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: true))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
  end

  test "handles already-sending status" do
    @welcome_email.update!(status: "sending")

    UserMailer.expects(:welcome).with(@welcome_email).returns(mock(deliver_now: true))

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "sent", @welcome_email.status
  end

  test "does nothing for non-existent email" do
    UserMailer.expects(:welcome).never

    assert_nothing_raised do
      WelcomeMailJob.perform_now(999_999)
    end
  end

  test "does nothing for non-approved email" do
    @welcome_email.update!(status: "generated")
    UserMailer.expects(:welcome).never

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "generated", @welcome_email.status
  end

  test "marks failed on send error" do
    UserMailer.expects(:welcome).with(@welcome_email).raises(StandardError, "SMTP connection refused")

    WelcomeMailJob.perform_now(@welcome_email.id)

    @welcome_email.reload
    assert_equal "failed", @welcome_email.status
    assert_includes @welcome_email.error_message, "SMTP connection refused"
  end
end
