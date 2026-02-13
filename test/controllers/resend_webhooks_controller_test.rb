require "test_helper"

class ResendWebhooksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
  end

  test "creates email event for sent webhook" do
    payload = {
      type: "email.sent",
      data: {
        to: [@user.email_address],
        email_id: "re_abc123",
        subject: "Sign in to Garry's List",
        tags: { mailer: "MagicLinkMailer_login_link" }
      }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    event = EmailEvent.last
    assert_equal @user.email_address, event.email_address
    assert_equal "sent", event.event_type
    assert_equal "re_abc123", event.resend_email_id
    assert_equal "Sign in to Garry's List", event.subject
    assert_equal "MagicLinkMailer_login_link", event.mailer_class
    assert_equal @user.id, event.user_id
  end

  test "creates email event for bounced webhook" do
    payload = {
      type: "email.bounced",
      data: { to: [@user.email_address], email_id: "re_bounce1" }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    assert_equal "bounced", EmailEvent.last.event_type
  end

  test "creates email event for clicked webhook with URL" do
    payload = {
      type: "email.clicked",
      data: {
        to: [@user.email_address],
        email_id: "re_click1",
        click: { link: "https://garryslist.org/article/1" }
      }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    event = EmailEvent.last
    assert_equal "clicked", event.event_type
    assert_equal "https://garryslist.org/article/1", event.clicked_url
  end

  test "handles unknown email address gracefully" do
    payload = {
      type: "email.sent",
      data: { to: ["unknown@example.com"], email_id: "re_unknown" }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    assert_nil EmailEvent.last.user_id
  end

  test "handles multiple recipients" do
    user2 = users(:verified_user)
    payload = {
      type: "email.delivered",
      data: { to: [@user.email_address, user2.email_address], email_id: "re_multi" }
    }

    assert_difference "EmailEvent.count", 2 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "ignores unknown event types" do
    payload = {
      type: "email.unknown_type",
      data: { to: [@user.email_address] }
    }

    assert_no_difference "EmailEvent.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "returns bad_request for invalid JSON" do
    post webhooks_resend_path, params: "not json", headers: { "Content-Type" => "application/json" }
    assert_response :bad_request
  end

  test "returns ok for empty recipients" do
    payload = { type: "email.sent", data: { to: [] } }

    assert_no_difference "EmailEvent.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "duplicate webhook with same svix_id creates only one event" do
    payload = {
      type: "email.sent",
      data: {
        to: [@user.email_address],
        email_id: "re_dedup1",
        subject: "Test dedup"
      }
    }
    headers = { "Content-Type" => "application/json", "svix-id" => "msg_dedup_test_123" }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: headers
    end
    assert_response :ok

    # Retry with same svix_id should be idempotent
    assert_no_difference "EmailEvent.count" do
      post webhooks_resend_path, params: payload.to_json, headers: headers
    end
    assert_response :ok
  end

  test "stores webhook_id from svix-id header" do
    payload = {
      type: "email.sent",
      data: { to: [@user.email_address], email_id: "re_svix1" }
    }

    post webhooks_resend_path, params: payload.to_json,
      headers: { "Content-Type" => "application/json", "svix-id" => "msg_abc_xyz" }

    assert_response :ok
    assert_equal "msg_abc_xyz", EmailEvent.last.webhook_id
  end

  test "infrastructure errors are reported to Sentry but return ok" do
    payload = {
      type: "email.sent",
      data: { to: [@user.email_address], email_id: "re_infra1" }
    }

    # Simulate an infrastructure error (e.g., DB connection failure)
    EmailEvent.stubs(:create!).raises(PG::ConnectionBad.new("connection lost"))

    if defined?(Sentry)
      Sentry.expects(:capture_exception).once
    end

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok
  end
end
