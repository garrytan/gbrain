class UnsubscribesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login
  skip_before_action :verify_authenticity_token, only: [:one_click]

  before_action :set_payload_from_token, only: [:show, :unsubscribe]

  EMAIL_TYPES = %w[digest event comment].freeze

  # GET /unsubscribe/:token
  # Human-facing preferences page — no login required.
  # ?unsubscribed=1 is set by the PRG redirect from #unsubscribe after a successful POST.
  def show
    unless @user && EMAIL_TYPES.include?(@email_type)
      render :expired, layout: "application"
      return
    end

    @unsubscribed = params[:unsubscribed] == "1"
    render layout: "application"
  end

  # POST /unsubscribe/:token
  # Browser form submission — unsubscribes then redirects (PRG) so refresh doesn't re-POST.
  def unsubscribe
    unless @user && EMAIL_TYPES.include?(@email_type)
      render :expired, layout: "application", status: :unprocessable_entity
      return
    end

    perform_unsubscribe(@user, @email_type)
    redirect_to email_unsubscribe_path(token: params[:token], unsubscribed: 1)
  end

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
    unless user && EMAIL_TYPES.include?(payload[:email_type])
      head :gone
      return
    end

    perform_unsubscribe(user, payload[:email_type])
    head :ok
  end

  private

  def set_payload_from_token
    payload = verify_token(params[:token])
    if payload
      @user = User.find_by(id: payload[:user_id])
      @email_type = payload[:email_type]
    end
  end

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
    else
      raise ArgumentError, "Unknown email_type: #{email_type.inspect}"
    end
  end
end
