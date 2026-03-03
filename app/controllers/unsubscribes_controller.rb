class UnsubscribesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login
  skip_before_action :verify_authenticity_token, only: [:one_click]

  # POST /unsubscribe/one_click/:token
  # RFC 8058 machine endpoint — Gmail/Microsoft POST here directly.
  # No UI, no CSRF, no auth. Token in URL provides authentication.
  def one_click
    unless params["List-Unsubscribe"] == "One-Click"
      head :bad_request
      return
    end

    payload = verify_token(params[:token])
    unless payload
      head :gone
      return
    end

    user = User.find_by(id: payload[:user_id])
    unless user
      head :gone
      return
    end

    perform_unsubscribe(user, payload[:email_type])
    head :ok
  end

  private

  def verify_token(token)
    data = Rails.application.message_verifier("email_unsubscribe").verify(token)
    {
      user_id: data["user_id"] || data[:user_id],
      email_type: data["email_type"] || data[:email_type]
    }
  rescue ActiveSupport::MessageVerifier::InvalidSignature
    nil
  end

  def perform_unsubscribe(user, email_type)
    case email_type
    when "digest"
      user.update!(email_frequency: "off")
    when "event"
      user.update!(event_notifications: false)
    when "comment"
      user.update!(comment_notifications: false)
      user.comment_subscriptions.destroy_all
    end
  end
end
