class OauthController < ApplicationController
  include IdentityBlockCheckable
  allow_unauthenticated_access only: %i[google google_callback]
  # OAuth start + callback must reach the controller even when an outlet's
  # gate is up — they're how an anonymous visitor signs in to satisfy the
  # gate's predicate. `google_link` (linking a Google identity to an
  # already-signed-in account) leaves the gate enforced; it's only callable
  # while authenticated, so the gate has already been satisfied if reached.
  skip_before_action :enforce_gate, only: %i[google google_callback]

  def google
    session[:accepted_tos] = true if params[:accept_tos] == "1"
    # Track which page initiated OAuth: /apply passes accept_tos, /session/new doesn't
    session[:account_creation_channel] = params[:accept_tos] == "1" ? "apply" : "login"

    initiate_google_oauth(intent: "login")
  end

  # GET /auth/google/link — initiate Google OAuth to link a new identity to current account
  def google_link
    initiate_google_oauth(intent: "link")
  end

  def google_callback
    if params[:error].present?
      redirect_to new_session_path, alert: "Google authentication failed: #{params[:error]}"
      return
    end

    unless verify_oauth_state!
      redirect_to new_session_path, alert: "Authentication failed: invalid state. Please try again."
      return
    end

    token = google_oauth_client.auth_code.get_token(
      params[:code],
      redirect_uri: google_callback_url
    )

    user_info = fetch_google_user_info(token.token)

    # Branch: linking a new Google identity to existing account vs logging in
    intent = session.delete(:oauth_intent) || "login"
    if intent == "link"
      handle_google_link(user_info)
    else
      handle_google_login(user_info)
    end
  rescue OAuth2::Error, StandardError => e
    Rails.logger.error("Google OAuth error: #{e.message}")
    redirect_to new_session_path, alert: "Google authentication failed. Please try again."
  end

  private

  def initiate_google_oauth(intent:)
    state = SecureRandom.hex(32)
    session[:oauth_state] = state
    session[:oauth_intent] = intent

    redirect_to google_oauth_client.auth_code.authorize_url(
      redirect_uri: google_callback_url,
      scope: "email profile",
      access_type: "offline",
      state: state
    ), allow_other_host: true
  end

  def verify_oauth_state!
    expected_state = session.delete(:oauth_state)
    expected_state.present? && ActiveSupport::SecurityUtils.secure_compare(params[:state].to_s, expected_state)
  end

  def handle_google_login(user_info)
    # Check linked OAuth identities first, then fall back to existing find_or_create
    user = User.find_by_any_oauth(provider: "google", uid: user_info["id"])

    if user
      # Found via primary or linked OAuth identity
      Rails.logger.info("[OAuth] Login via #{user.provider == 'google' && user.uid == user_info['id'] ? 'primary' : 'linked'} Google identity for user ##{user.id}")
    else
      is_new_user = User.find_by_email_or_canonical(user_info["email"]).nil?

      user = User.find_or_create_from_oauth(
        provider: "google",
        uid: user_info["id"],
        email: user_info["email"],
        name: user_info["name"]
      )

      if user.blocked?
        redirect_to blocked_path
        return
      end

      # Check identity blocks for new users
      if is_new_user && identity_block_enforced?(user)
        redirect_to after_authentication_url
        return
      end

      user.update!(accepted_tos_at: Time.current) if session.delete(:accepted_tos) && user.accepted_tos_at.blank?
      channel = session.delete(:account_creation_channel) || "login"
      if is_new_user && user.signup_metadata.blank?
        user.update!(signup_metadata: build_signup_metadata(source: "oauth", channel: channel))
      end
    end

    if user.blocked?
      redirect_to blocked_path
      return
    end

    user.update!(email_verified_at: Time.current) if user.email_verified_at.blank?
    start_new_session_for user

    # New users (no membership) go to apply flow; returning users go to their stored URL
    if user.membership.nil?
      redirect_to membership_path, notice: "Successfully signed in with Google!"
    else
      redirect_to after_authentication_url, notice: "Successfully signed in with Google!"
    end
  end

  def handle_google_link(user_info)
    unless authenticated?
      redirect_to account_path, alert: "Your session expired. Please try linking your Google account again."
      return
    end

    google_email = user_info["email"]&.strip&.downcase
    google_uid = user_info["id"]

    # Check if this Google identity is already linked to any user
    existing = User.find_by_any_oauth(provider: "google", uid: google_uid)
    if existing
      if existing.id == current_user.id
        redirect_to account_path, notice: "This Google account is already linked."
      else
        redirect_to account_path, alert: "This Google account is already linked to another user."
      end
      return
    end

    # Check if the email is already taken
    canonical = User.canonicalize_email(google_email)
    existing_owner = User.find_by_email_or_canonical(google_email)
    if LinkedEmail.exists?(email: google_email) || LinkedEmail.exists?(canonical_email: canonical) || (existing_owner && existing_owner.id != current_user.id)
      redirect_to account_path, alert: "The email #{google_email} is already associated with another account."
      return
    end

    # Create the linked email (auto-verified since Google verified the email)
    current_user.linked_emails.create!(
      email: google_email,
      provider: "google",
      uid: google_uid,
      verified_at: Time.current,
      source: "google_oauth"
    )

    Rails.logger.info("[OAuth] Linked Google account to user ##{current_user.id} (email: #{google_email}, uid: #{google_uid})")
    redirect_to account_path, notice: "Google account #{google_email} linked successfully!"
  rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique => e
    Rails.logger.warn("[OAuth] Failed to link Google account for user ##{current_user.id}: #{e.message}")
    redirect_to account_path, alert: "Could not link this Google account. The email may already be in use."
  end

  def google_oauth_client
    @google_oauth_client ||= OAuth2::Client.new(
      Rails.application.credentials.dig(:google, :client_id),
      Rails.application.credentials.dig(:google, :client_secret),
      site: "https://accounts.google.com",
      authorize_url: "/o/oauth2/auth",
      token_url: "/o/oauth2/token"
    )
  end

  def google_callback_url
    oauth_google_callback_url
  end

  def fetch_google_user_info(access_token)
    uri = URI("https://www.googleapis.com/oauth2/v2/userinfo")
    req = Net::HTTP::Get.new(uri)
    req["Authorization"] = "Bearer #{access_token}"
    response = Net::HTTP.start(uri.hostname, uri.port, use_ssl: true) { |http| http.request(req) }
    JSON.parse(response.body)
  end
end
