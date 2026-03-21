require "test_helper"

class BounceInterceptorTest < ActiveSupport::TestCase
  setup do
    @message = Mail::Message.new(to: "good@example.com", from: "noreply@notify.localhost", subject: "Test")
  end

  test "passes through when no recipients have bounced" do
    BounceInterceptor.delivering_email(@message)
    assert_equal ["good@example.com"], @message.to
    assert @message.perform_deliveries
  end

  test "removes bounced recipients when some remain" do
    # Create a bounce event for one recipient
    EmailEvent.create!(email_address: "bounced@example.com", event_type: "bounced",
      resend_email_id: "test_1", payload: {})

    @message.to = ["good@example.com", "bounced@example.com"]
    BounceInterceptor.delivering_email(@message)

    assert_equal ["good@example.com"], @message.to
    assert @message.perform_deliveries
  end

  test "suppresses delivery when all recipients have bounced" do
    EmailEvent.create!(email_address: "bounced1@example.com", event_type: "bounced",
      resend_email_id: "test_2", payload: {})
    EmailEvent.create!(email_address: "bounced2@example.com", event_type: "bounced",
      resend_email_id: "test_3", payload: {})

    @message.to = ["bounced1@example.com", "bounced2@example.com"]
    BounceInterceptor.delivering_email(@message)

    assert_equal false, @message.perform_deliveries
  end

  test "handles nil message.to" do
    @message.to = nil
    assert_nothing_raised { BounceInterceptor.delivering_email(@message) }
  end

  test "cleared bounce allows delivery" do
    # Bounce then deliver (clears bounce)
    EmailEvent.create!(email_address: "recovered@example.com", event_type: "bounced",
      resend_email_id: "test_4", payload: {}, created_at: 2.days.ago)
    EmailEvent.create!(email_address: "recovered@example.com", event_type: "delivered",
      resend_email_id: "test_5", payload: {}, created_at: 1.day.ago)

    @message.to = ["recovered@example.com"]
    BounceInterceptor.delivering_email(@message)

    assert_equal ["recovered@example.com"], @message.to
    assert @message.perform_deliveries
  end
end
