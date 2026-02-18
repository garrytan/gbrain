require "test_helper"

# Smoke test for Resend API integration
#
# Tests that the Resend API key is valid and can send emails.
# Gated behind API_SMOKE=1 to prevent accidental runs.
#
# Usage:
#   API_SMOKE=1 bin/test-lane test/smoke/resend_webhook_test.rb
#
class ResendWebhookTest < ActiveSupport::TestCase
  setup do
    unless ENV["API_SMOKE"]
      skip "Skipping smoke test (set API_SMOKE=1 to run)"
    end
  end

  test "resend API key is configured and valid" do
    key = Rails.application.credentials.dig(:resend, :api_key) || ENV["RESEND_API_KEY"]
    assert key.present?, "Resend API key must be configured"
    assert key.start_with?("re_"), "Resend API key should start with 're_'"
  end

  test "can send test email via Resend API" do
    result = Resend::Emails.send({
      from: "Garry's List <garry@garryslist.org>",
      to: ["garry@garryslist.org"],
      subject: "[Smoke Test] Resend API - #{Rails.env} - #{Time.current.strftime('%Y-%m-%d %H:%M')}",
      html: "<p>Smoke test email from #{Rails.env} at #{Time.current}.</p>"
    })

    assert result["id"].present?, "Resend should return an email ID"
    puts "  Sent test email with Resend ID: #{result['id']}"
  end

  test "webhook secret is configured" do
    secret = Rails.application.credentials.dig(:resend, :webhook_secret)
    assert secret.present?, "Webhook secret must be configured for production"
  end

  test "diagnostic service runs without errors" do
    diag = ResendDiagnosticService.new
    result = diag.run_all

    assert result[:api_key][:present], "API key should be present"
    puts "  API key: #{result[:api_key][:prefix]}"
    puts "  Reply domain: #{result[:reply_domain]}"
    puts "  Email events: #{result[:email_event_stats][:total]}"
    puts "  User replies: #{result[:user_reply_stats][:total]}"
  end
end
