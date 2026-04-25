class MetaWebhooksController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login
  skip_forgery_protection

  def create
    unless app_secret.present?
      Rails.logger.error("[MetaWebhook] app_secret not configured — cannot verify signed requests")
      head :service_unavailable and return
    end

    signed_request = params[:signed_request]
    head :bad_request and return unless signed_request.present?

    data = parse_signed_request(signed_request)
    head :bad_request and return unless data

    user_id = data["user_id"]
    confirmation_code = SecureRandom.hex(10)

    Rails.logger.info("[MetaWebhook] Data deletion request received user_id=#{user_id} confirmation_code=#{confirmation_code}")

    begin
      AdminMailer.meta_data_deletion_request(user_id: user_id, confirmation_code: confirmation_code).deliver_later
    rescue => e
      Rails.logger.error("[MetaWebhook] Failed to send admin notification: #{e.message}")
    end

    status_url = "#{root_url.chomp('/')}#{webhooks_meta_status_path(code: confirmation_code)}"

    render json: { url: status_url, confirmation_code: confirmation_code }
  end

  def status
    @code = params[:code]
  end

  private

  def parse_signed_request(signed_request)
    encoded_sig, payload = signed_request.split(".", 2)
    return nil unless encoded_sig && payload

    sig = base64_url_decode(encoded_sig)
    data = JSON.parse(base64_url_decode(payload))

    expected_sig = OpenSSL::HMAC.digest("SHA256", app_secret, payload)
    return nil unless ActiveSupport::SecurityUtils.secure_compare(sig, expected_sig)

    data
  rescue JSON::ParserError, ArgumentError
    nil
  end

  def base64_url_decode(input)
    padded = input.tr("-_", "+/")
    padded += "=" * ((4 - padded.length % 4) % 4)
    Base64.strict_decode64(padded)
  end

  def app_secret
    @app_secret ||= Rails.application.credentials.dig(:meta, :app_secret) || ENV["META_APP_SECRET"]
  end
end
