class StripeWebhooksController < ApplicationController
  skip_before_action :require_authentication
  skip_before_action :require_invite_or_login
  skip_forgery_protection

  def create
    payload = request.body.read
    sig_header = request.env["HTTP_STRIPE_SIGNATURE"]
    webhook_secret = Rails.application.credentials.dig(:stripe, :webhook_signing_secret)

    begin
      event = if webhook_secret.present?
        Stripe::Webhook.construct_event(payload, sig_header, webhook_secret)
      elsif Rails.env.local?
        # In development/test without webhook secret, parse directly
        data = JSON.parse(payload, symbolize_names: true)
        Stripe::Event.construct_from(data)
      else
        Rails.logger.error("Stripe webhook_signing_secret is not configured!")
        Sentry.capture_message("Stripe webhook received without signing secret configured", level: :error) if defined?(Sentry)
        head :internal_server_error and return
      end
    rescue JSON::ParserError
      head :bad_request and return
    rescue Stripe::SignatureVerificationError
      Sentry.capture_message("Stripe webhook signature failed", level: :warning, extra: { ip: request.remote_ip }) if defined?(Sentry)
      head :bad_request and return
    end

    case event.type
    when "checkout.session.completed"
      handle_checkout_completed(event.data.object)
    end

    head :ok
  end

  private

  def handle_checkout_completed(session)
    payment = StripePayment.find_by(stripe_session_id: session.id)
    return unless payment

    payment.update!(
      status: "completed",
      stripe_payment_intent_id: session.payment_intent
    )

    membership = payment.user.membership
    membership&.activate!(source: "stripe") if membership&.approved?
  end
end
