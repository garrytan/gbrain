class OauthController < ApplicationController
  allow_unauthenticated_access

  def google
    redirect_to google_oauth_client.auth_code.authorize_url(
      redirect_uri: google_callback_url,
      scope: "email profile",
      access_type: "offline"
    ), allow_other_host: true
  end

  def google_callback
    if params[:error].present?
      redirect_to new_session_path, alert: "Google authentication failed: #{params[:error]}"
      return
    end

    token = google_oauth_client.auth_code.get_token(
      params[:code],
      redirect_uri: google_callback_url
    )

    user_info = fetch_google_user_info(token.token)

    is_new_user = !User.exists?(email_address: user_info["email"]&.strip&.downcase)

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

    user.update!(email_verified_at: Time.current) if user.email_verified_at.blank?
    user.update!(signup_metadata: build_signup_metadata(source: "oauth")) if is_new_user && user.signup_metadata.blank?
    start_new_session_for user

    # New users (no membership) go to apply flow; returning users go to their stored URL
    if user.membership.nil?
      redirect_to membership_path, notice: "Successfully signed in with Google!"
    else
      redirect_to after_authentication_url, notice: "Successfully signed in with Google!"
    end
  rescue OAuth2::Error, StandardError => e
    Rails.logger.error("Google OAuth error: #{e.message}")
    redirect_to new_session_path, alert: "Google authentication failed. Please try again."
  end

  private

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
    uri.query = URI.encode_www_form(access_token: access_token)
    response = Net::HTTP.get_response(uri)
    JSON.parse(response.body)
  end
end
