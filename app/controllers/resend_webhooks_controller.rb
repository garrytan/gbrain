class ResendWebhooksController < ApplicationController
  skip_before_action :require_authentication
  skip_forgery_protection

  def create
    payload = request.body.read
    webhook_secret = Rails.application.credentials.dig(:resend, :webhook_secret)

    if webhook_secret.present?
      begin
        Resend::Webhooks.verify(
          payload: payload,
          headers: {
            svix_id: request.headers["svix-id"],
            svix_timestamp: request.headers["svix-timestamp"],
            svix_signature: request.headers["svix-signature"]
          },
          webhook_secret: webhook_secret
        )
      rescue => e
        Rails.logger.warn("[ResendWebhook] Signature verification failed: #{e.message}")
        head :bad_request and return
      end
    end

    event = begin
      JSON.parse(payload, symbolize_names: true)
    rescue JSON::ParserError
      head :bad_request and return
    end

    handle_event(event)
    head :ok
  end

  private

  def handle_event(event)
    event_type = event[:type]
    data = event[:data] || {}

    short_type = event_type&.sub("email.", "")
    return unless EmailEvent::EVENT_TYPES.include?(short_type)

    recipients = extract_recipients(data)
    return if recipients.empty?

    resend_email_id = data[:email_id]
    subject = data[:subject]
    mailer_class = extract_mailer_tag(data)
    clicked_url = data.dig(:click, :link) if short_type == "clicked"

    recipients.each do |email|
      user = User.find_by(email_address: email.strip.downcase)

      EmailEvent.create!(
        email_address: email,
        event_type: short_type,
        resend_email_id: resend_email_id,
        mailer_class: mailer_class,
        subject: subject,
        clicked_url: clicked_url,
        payload: data,
        user_id: user&.id
      )

      Rails.logger.info("[ResendWebhook] #{short_type} for #{email}#{user ? " (user ##{user.id})" : ""}")
    end
  rescue => e
    Rails.logger.error("[ResendWebhook] Error handling event: #{e.class}: #{e.message}")
    # Still return 200 to avoid Resend retrying
  end

  def extract_recipients(data)
    if data[:to].is_a?(Array)
      data[:to]
    elsif data[:to].is_a?(String)
      [data[:to]]
    else
      []
    end
  end

  def extract_mailer_tag(data)
    tags = data[:tags]
    return nil unless tags.is_a?(Hash)
    tags[:mailer] || tags["mailer"]
  end
end
