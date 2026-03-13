# frozen_string_literal: true

# Receives webhooks from Mosaic video editing API.
# Follows StripeWebhooksController pattern.
class MosaicWebhooksController < ApplicationController
  skip_before_action :require_authentication
  skip_before_action :require_invite_or_login
  skip_forgery_protection

  def create
    payload = request.body.read
    signature = request.headers["X-Mosaic-Signature"]

    # Verify signature — Mosaic sends the webhook secret as a plaintext string
    # in X-Mosaic-Signature (direct comparison, not HMAC)
    webhook_secret = Rails.application.credentials.dig(:mosaic, :webhook_secret)
    if webhook_secret.present? && signature.present?
      unless ActiveSupport::SecurityUtils.secure_compare(webhook_secret, signature)
        Rails.logger.warn "[MosaicWebhooksController] Signature verification failed"
        head :bad_request and return
      end
    elsif webhook_secret.present?
      Rails.logger.warn "[MosaicWebhooksController] Missing signature header"
      head :bad_request and return
    end
    # If no webhook_secret configured: reject in production, warn in dev
    if !webhook_secret.present? && !signature.present?
      if Rails.env.production?
        Rails.logger.error "[MosaicWebhooksController] webhook_secret not configured in production — rejecting"
        head :unauthorized and return
      else
        Rails.logger.warn "[MosaicWebhooksController] webhook_secret not configured — skipping verification (dev only)"
      end
    end

    begin
      event = JSON.parse(payload)
    rescue JSON::ParserError
      head :bad_request and return
    end

    MosaicWebhookHandler.new.handle(event)

    head :ok
  end
end
