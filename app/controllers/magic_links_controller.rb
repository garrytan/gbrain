class MagicLinksController < ApplicationController
  include IdentityBlockCheckable
  allow_unauthenticated_access
  # Magic-link request + redeem must work while a gate is up — they're
  # one of the auth methods the user picks at /sessions/new to satisfy
  # the gate's predicate.
  skip_before_action :enforce_gate
  rate_limit to: 3, within: 1.minute, only: :check_email, with: -> {
    render json: { error: "Too many requests. Try again later." }, status: :too_many_requests
  }
  rate_limit to: 5, within: 1.minute, only: :create, with: -> {
    redirect_to new_session_path, alert: "Too many requests. Try again later."
  }

  # POST /auth/magic_link — send a magic link email
  def create
    email = email_param
    user = User.find_by_any_email(email) if email.present?

    unless user
      # Auto-create user for unknown emails
      new_user = User.new(email_address: email)
      if new_user.save
        new_user.update!(signup_metadata: build_signup_metadata(source: "login", channel: "login"))
        if identity_block_enforced?(new_user)
          redirect_to magic_link_sent_path
          return
        end
        user = new_user
      end
    end

    if user && !user.blocked?
      token = user.generate_token_for(:magic_link)
      MagicLinkMailer.login_link(user, token, to_email: email).deliver_later
    end

    # Always show success to avoid email enumeration
    redirect_to magic_link_sent_path
  end

  # GET /auth/magic_link/sent — "check your email" interstitial
  def sent
  end

  # GET /auth/magic_link/:token — consume the token and create session
  # Tries :magic_link first (15min), falls back to :digest_auth (7 days)
  def show
    user = User.find_by_token_for(:magic_link, params[:token]) ||
           User.find_by_token_for(:digest_auth, params[:token])

    if user&.blocked?
      redirect_to blocked_path
      return
    end

    if user
      user.update!(email_verified_at: Time.current) if user.email_verified_at.blank?
      start_new_session_for(user)
      complete_pending_email_verification
      if user.force_password_reset?
        redirect_to set_password_account_path
      else
        redirect_to resolve_redirect_url
      end
    else
      redirect_to new_session_path, alert: "This link has expired or is invalid. Please try again."
    end
  end

  # POST /auth/check_email — AJAX: determine login method for email
  #
  # Auto-creates users for unknown emails so the login page doubles
  # as a signup entry point. Returns `created: true` when a new account
  # was made (used by client-side localStorage rate limiting).
  def check_email
    email = email_param
    user = User.find_by_any_email(email) if email.present?
    created = false

    if user && user.password_digest.present? && !user.force_password_reset?
      render json: { method: "password" }
    else
      unless user
        # Auto-create user for unknown emails
        new_user = User.new(email_address: email)
        if new_user.save
          new_user.update!(signup_metadata: build_signup_metadata(source: "login", channel: "login"))
          if identity_block_enforced?(new_user)
            render json: { method: "magic_link", created: true }
            return
          end
          user = new_user
          created = true
        end
      end

      if user && !user.blocked?
        token = user.generate_token_for(:magic_link)
        MagicLinkMailer.login_link(user, token, to_email: email).deliver_later
      end

      render json: { method: "magic_link", created: created }
    end
  end

  private

  ALLOWED_REDIRECT_PREFIXES = %w[/apply /account /membership /chat /].freeze

  def resolve_redirect_url
    path = params[:redirect_to]
    path.present? && safe_redirect?(path) ? path : after_authentication_url
  end

  def safe_redirect?(path)
    path.start_with?("/") && !path.start_with?("//") &&
      ALLOWED_REDIRECT_PREFIXES.any? { |prefix| path == prefix || path.start_with?("#{prefix}?") || path.start_with?("#{prefix}/") }
  end
end
