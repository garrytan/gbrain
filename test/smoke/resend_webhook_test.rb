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
    # Retry once on rate limit (other smoke tests may have just hit Resend API)
    retries = 0
    begin
      result = Resend::Emails.send({
        from: "Garry's List <noreply@#{AppConstants.email_domain(:notifications)}>",
        to: ["garry@garryslist.org"],
        subject: "[Smoke Test] Resend API - #{Rails.env} - #{Time.current.strftime('%Y-%m-%d %H:%M')}",
        html: "<p>Smoke test email from #{Rails.env} at #{Time.current}.</p>"
      })
    rescue Resend::Error::RateLimitExceededError
      retries += 1
      if retries <= 2
        sleep 1.5
        retry
      else
        raise
      end
    end

    email_id = result[:id] || result["id"]
    assert email_id.present?, "Resend should return an email ID"
    puts "  Sent test email with Resend ID: #{email_id}"
  end

  test "webhook secret is configured for production" do
    diag = ResendDiagnosticService.new
    result = diag.run_all
    prod_secret = result.dig(:environments, :production, :webhook_secret)
    assert prod_secret[:present], "Production webhook secret must be configured"

    staging_secret = result.dig(:environments, :staging, :webhook_secret)
    assert staging_secret[:present], "Staging webhook secret must be configured"
  end

  test "diagnostic service runs without errors" do
    diag = ResendDiagnosticService.new
    result = diag.run_all

    assert result[:api_key][:present], "API key should be present"
    puts "  API key: #{result[:api_key][:prefix]}"

    # Environment data is nested under :environments
    prod_env = result.dig(:environments, :production)
    puts "  Reply domain: #{prod_env&.dig(:reply_domain)}"

    # DB stats are nested under :db_stats
    db_stats = result[:db_stats] || {}
    puts "  Email events: #{db_stats.dig(:email_event_stats, :total)}"
    puts "  User replies: #{db_stats.dig(:user_reply_stats, :total)}"
  end
end
