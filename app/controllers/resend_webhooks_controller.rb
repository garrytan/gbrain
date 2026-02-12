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
    webhook_id = request.headers["svix-id"]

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
        webhook_id: webhook_id,
        payload: data,
        user_id: user&.id
      )

      Rails.logger.info("[ResendWebhook] #{short_type} for #{email}#{user ? " (user ##{user.id})" : ""}")
    end
  rescue ActiveRecord::RecordNotUnique
    # Duplicate webhook delivery (same svix_id) — already processed, safe to ignore
    Rails.logger.info("[ResendWebhook] Duplicate webhook skipped: #{webhook_id}")
  rescue ActiveRecord::RecordInvalid, ArgumentError, TypeError, NoMethodError => e
    # Data/code errors — our problem, not Resend's. Log but don't retry.
    Rails.logger.warn("[ResendWebhook] Data error: #{e.class}: #{e.message}")
  rescue => e
    # Infrastructure errors (PG::ConnectionBad, etc.) — report to monitoring
    Rails.logger.error("[ResendWebhook] Unexpected error: #{e.class}: #{e.message}")
    Sentry.capture_exception(e, extra: { event_type: event_type, webhook_id: webhook_id }) if defined?(Sentry)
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
