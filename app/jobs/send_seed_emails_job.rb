require "net/http"
require "json"

# Sends test emails to MailReach seed addresses via raw Resend API.
#
# Uses raw API calls (not ActionMailer) because:
# - Seed addresses aren't real users — interceptors would block/redirect them
# - We need to match the exact email format that production sends
#
#   CreateSpamTestJob → [SendSeedEmailsJob] → PollSpamTestJob
#
class SendSeedEmailsJob < ApplicationJob
  queue_as :low

  RESEND_API_URL = "https://api.resend.com/emails".freeze
  FROM_ADDRESS = "Garry Tan <garry@garryslist.org>".freeze
  SUBJECT = "Test Email".freeze
  DELAY_BETWEEN_SENDS = 1 # seconds, to avoid Resend's 2 req/s rate limit
  MAX_RETRIES_PER_EMAIL = 3

  def perform(spam_test_id, seed_emails, mailreach_code = nil)
    spam_test = SpamTest.find(spam_test_id)
    return if spam_test.terminal?

    resend_key = Rails.application.credentials.dig(:resend, :api_key)
    raise "Resend API key not configured" if resend_key.blank?

    @mailreach_code = mailreach_code
    sent = 0
    failed = 0

    seed_emails.each do |email|
      break if spam_test.reload.terminal?

      success = send_email(resend_key, email)
      if success
        sent += 1
      else
        failed += 1
      end
      sleep(DELAY_BETWEEN_SENDS)
    end

    Rails.logger.info("[SendSeedEmailsJob] SpamTest ##{spam_test_id}: #{sent} sent, #{failed} failed of #{seed_emails.size}")
    spam_test.update!(seeds_total: seed_emails.size, seeds_sent: sent, seeds_failed: failed)

    if sent == 0
      spam_test.mark_failed!("All seed emails failed to send")
    else
      # Wait 30 seconds for MailReach to start processing, then poll
      PollSpamTestJob.set(wait: 30.seconds).perform_later(spam_test.id, 0)
    end
  end

  private

  def send_email(api_key, to_address)
    uri = URI(RESEND_API_URL)
    retries = 0

    loop do
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = true
      http.open_timeout = 10
      http.read_timeout = 15

      request = Net::HTTP::Post.new(uri)
      request["Authorization"] = "Bearer #{api_key}"
      request["Content-Type"] = "application/json"
      request.body = {
        from: FROM_ADDRESS,
        to: to_address,
        subject: SUBJECT,
        html: test_email_html
      }.to_json

      response = http.request(request)

      if response.is_a?(Net::HTTPSuccess) || response.is_a?(Net::HTTPCreated)
        return true
      elsif response.code == "429" && retries < MAX_RETRIES_PER_EMAIL
        retries += 1
        sleep(retries) # Backoff: 1s, 2s, 3s
      else
        Rails.logger.warn("[SendSeedEmailsJob] Failed to send to #{to_address}: #{response.code} #{response.body}")
        return false
      end
    end
  end

  def test_email_html
    <<~HTML
      <!DOCTYPE html>
      <html>
      <head>
        <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body { margin: 0; padding: 0; background-color: #F5F3F0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.5; color: #2F2C27; }
          .email-wrapper { max-width: 560px; margin: 0 auto; padding: 40px 20px; }
          .email-header { text-align: center; padding-bottom: 24px; border-bottom: 1px solid #E2DFDA; margin-bottom: 32px; }
          .email-body p { margin: 0 0 16px; }
          .email-body a { color: #B04A32; text-decoration: underline; }
          .email-footer { margin-top: 40px; padding-top: 24px; border-top: 1px solid #E2DFDA; font-size: 13px; color: #7A7570; text-align: center; }
        </style>
      </head>
      <body>
        <div class="email-wrapper">
          <div class="email-header">
            <img src="https://garryslist.org/assets/logo.png" alt="Garry's List" height="40">
          </div>
          <div class="email-body">
            <h1 style="font-size: 20px; font-weight: 600; margin-bottom: 24px;">You're invited</h1>
            <p style="font-size: 15px; line-height: 1.6; margin-bottom: 16px;">Hey there &mdash; I'd love to see you at our upcoming event.</p>
            <p style="font-size: 15px; line-height: 1.6; margin-bottom: 8px;"><strong>Garry's List Spring Community Gathering</strong></p>
            <p style="font-size: 15px; color: #64748b; margin-bottom: 16px;">Saturday, March 15, 2026 at 6:00 PM</p>
            <p style="font-size: 15px; line-height: 1.6; margin-bottom: 24px;">Join us for an evening of conversation and community with fellow Bay Area members.</p>
            <div style="margin-bottom: 32px;">
              <a href="https://garryslist.org" style="display: inline-block; background-color: #b45309; color: white; padding: 12px 32px; border-radius: 6px; text-decoration: none; font-weight: 500; font-size: 15px;">RSVP Now</a>
            </div>
            <p style="font-size: 13px; color: #64748b; line-height: 1.5;">Click the button above to see event details and confirm your attendance.</p>
            #{@mailreach_code ? "<p style=\"font-size: 11px; color: #a0a0a0; margin-top: 24px;\">#{@mailreach_code}</p>" : ""}
          </div>
          <div class="email-footer">
            <p>Garry's List &mdash; A 501(c)(4) civic engagement organization for the Bay Area and California.</p>
          </div>
        </div>
      </body>
      </html>
    HTML
  end
end
