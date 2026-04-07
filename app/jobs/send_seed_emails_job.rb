require "net/http"
require "json"

# Sends test emails to MailReach seed addresses via raw Resend API.
#
# Renders a real recently-sent email through ActionMailer (via SpamTestEmailRenderer)
# then sends the HTML via raw Resend API. Uses raw API because seed addresses
# aren't real users — ActionMailer interceptors would block/redirect them.
#
#   CreateSpamTestJob → [SendSeedEmailsJob] → PollSpamTestJob
#
class SendSeedEmailsJob < ApplicationJob
  self.priority = Priority::Pipeline

  RESEND_API_URL = "https://api.resend.com/emails".freeze
  DELAY_BETWEEN_SENDS = 1 # seconds, to avoid Resend's 2 req/s rate limit
  MAX_RETRIES_PER_EMAIL = 3

  def perform(spam_test_id, seed_emails, mailreach_code = nil, email_type = "digest")
    spam_test = SpamTest.find(spam_test_id)
    return if spam_test.terminal?

    resend_key = Rails.application.credentials.dig(:resend, :api_key)
    raise "Resend API key not configured" if resend_key.blank?

    # Render a real email of the chosen type — computed once, sent to all seeds
    rendered = SpamTestEmailRenderer.render(email_type, mailreach_code: mailreach_code)
    @html = rendered[:html]
    @subject = rendered[:subject]
    @from_address = from_address_for_type(email_type)

    # Store the rendered HTML so admins can preview exactly what was sent
    spam_test.update!(rendered_html: @html)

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
  rescue ActiveRecord::RecordNotFound => e
    spam_test&.mark_failed!("No recent '#{email_type}' email found to use as template. Send one first, then re-run the test.")
    Rails.logger.error("[SendSeedEmailsJob] SpamTest ##{spam_test_id}: #{e.message}")
  rescue ArgumentError => e
    spam_test&.mark_failed!(e.message)
    Rails.logger.error("[SendSeedEmailsJob] SpamTest ##{spam_test_id}: #{e.message}")
  end

  private

  # Map email type to the from-address on the correct subdomain
  def from_address_for_type(email_type)
    category = case email_type
    when "digest" then :marketing
    when /^event_/ then :events
    when "welcome", "outreach", "response" then :transactional
    else :notifications
    end
    "Garry Tan <garry@#{AppConstants.email_domain(category)}>"
  end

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
        from: @from_address,
        to: to_address,
        subject: @subject,
        html: @html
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
end
