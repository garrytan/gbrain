require "test_helper"

class StagingRedirectInterceptorTest < ActiveSupport::TestCase
  test "rewrites recipient to staging address" do
    message = Mail::Message.new(
      to: "user@example.com",
      subject: "Welcome to Garry's List",
      from: "garry@notify.localhost"
    )

    StagingRedirectInterceptor.delivering_email(message)

    assert_equal ["hello+staging@garryslist.org"], message.to
  end

  test "prefixes subject with [STAGING]" do
    message = Mail::Message.new(
      to: "user@example.com",
      subject: "Welcome to Garry's List",
      from: "garry@notify.localhost"
    )

    StagingRedirectInterceptor.delivering_email(message)

    assert_equal "[STAGING] Welcome to Garry's List", message.subject
  end

  test "handles multiple recipients" do
    message = Mail::Message.new(
      to: ["user1@example.com", "user2@example.com"],
      subject: "Test",
      from: "garry@notify.localhost"
    )

    StagingRedirectInterceptor.delivering_email(message)

    assert_equal ["hello+staging@garryslist.org"], message.to
  end
end
