class SocialAuthController < ApplicationController
  # X (Twitter) OAuth 2.0 with PKCE
  def x
    verifier = SecureRandom.urlsafe_base64(32)
    challenge = Base64.urlsafe_encode64(Digest::SHA256.digest(verifier), padding: false)
    state = SecureRandom.hex(16)

    session[:x_oauth_verifier] = verifier
    session[:x_oauth_state] = state
    session[:social_auth_return_to] = request.referer

    params = {
      response_type: "code",
      client_id: x_client_id,
      redirect_uri: social_auth_x_callback_url,
      scope: current_user.admin? ? "tweet.read tweet.write media.write users.read offline.access block.read" : "tweet.read users.read",
      state: state,
      code_challenge: challenge,
      code_challenge_method: "S256"
    }

    redirect_to "https://x.com/i/oauth2/authorize?#{params.to_query}", allow_other_host: true
  end

  def x_callback
    if params[:error].present?
      redirect_to social_auth_return_path, alert: "X authentication failed: #{params[:error]}"
      return
    end

    if params[:state] != session[:x_oauth_state]
      redirect_to social_auth_return_path, alert: "X authentication failed: invalid state"
      return
    end

    # Exchange code for token
    token_response = exchange_x_code(params[:code])
    access_token = token_response["access_token"]

    # Fetch user profile
    user_info = fetch_x_user_info(access_token)

    # Soft-disconnect any existing active X connection for THIS user (preserves history)
    current_user.social_connections.active.where(provider: "x").find_each(&:soft_disconnect!)

    # Release this X identity if another user currently has it connected.
    # The most recent OAuth completes wins — the previous holder's connection
    # is soft-disconnected (tokens cleared, audit trail preserved).
    release_social_identity(provider: "x", uid: user_info["id"])

    # Create fresh connection
    connection = current_user.social_connections.create!(
      provider: "x",
      uid: user_info["id"],
      username: user_info["username"],
      display_name: user_info["name"],
      profile_url: "https://x.com/#{user_info['username']}",
      profile_image_url: user_info["profile_image_url"],
      raw_data: { "user_info" => user_info, "token_response" => token_response.except("access_token", "refresh_token") },
      access_token: token_response["access_token"],
      refresh_token: token_response["refresh_token"],
      token_expires_at: Time.current + (token_response["expires_in"] || 7200).seconds,
      verified_at: Time.current
    )

    AvatarScrapeJob.perform_later(current_user.id)

    # Clear stale X snapshot so screening re-fetches fresh data on next run.
    # Screening is triggered on application submit, not on social connect.
    clear_screening_snapshot("x")

    redirect_to social_auth_return_path, notice: "X account connected!"
  rescue StandardError => e
    Rails.logger.error("[SocialAuthController] X callback error: #{e.message}")
    redirect_to social_auth_return_path, alert: "X authentication failed. Please try again."
  ensure
    session.delete(:x_oauth_verifier)
    session.delete(:x_oauth_state)
  end

  # LinkedIn OAuth 2.0
  def linkedin
    state = SecureRandom.hex(16)
    session[:linkedin_oauth_state] = state
    session[:social_auth_return_to] = request.referer

    params = {
      response_type: "code",
      client_id: linkedin_client_id,
      redirect_uri: social_auth_linkedin_callback_url,
      scope: "openid profile email r_verify r_profile_basicinfo",
      state: state
    }

    redirect_to "https://www.linkedin.com/oauth/v2/authorization?#{params.to_query}", allow_other_host: true
  end

  def linkedin_callback
    if params[:error].present?
      redirect_to social_auth_return_path, alert: "LinkedIn authentication failed: #{params[:error_description]}"
      return
    end

    if params[:state] != session[:linkedin_oauth_state]
      redirect_to social_auth_return_path, alert: "LinkedIn authentication failed: invalid state"
      return
    end

    token_response = exchange_linkedin_code(params[:code])
    access_token = token_response["access_token"]

    user_info = fetch_linkedin_user_info(access_token)

    # Fetch profile details from /rest/identityMe (r_profile_basicinfo scope)
    # Returns a redirect-style URL (/profile-thirdparty-redirect/...) — per LinkedIn ToS
    # we store it as-is and use it as a clickable link (it redirects to the real profile)
    basic_profile = fetch_linkedin_basic_profile(access_token)
    profile_url = basic_profile[:profile_url]

    # Soft-disconnect any existing active LinkedIn connection for THIS user (preserves history)
    current_user.social_connections.active.where(provider: "linkedin").find_each(&:soft_disconnect!)

    # Release this LinkedIn identity if another user currently has it connected
    release_social_identity(provider: "linkedin", uid: user_info["sub"])

    # Create fresh connection
    connection = current_user.social_connections.create!(
      provider: "linkedin",
      uid: user_info["sub"],
      display_name: user_info["name"],
      profile_url: profile_url,
      profile_image_url: user_info["picture"],
      raw_data: {
        "user_info" => user_info,
        "basic_profile" => basic_profile[:profile_data],
        "token_response" => token_response.except("access_token", "refresh_token")
      },
      verified_at: Time.current
    )

    AvatarScrapeJob.perform_later(current_user.id)

    # Clear stale LinkedIn snapshot so screening re-fetches fresh data on next run.
    # Screening is triggered on application submit, not on social connect.
    clear_screening_snapshot("linkedin")

    redirect_to social_auth_return_path, notice: "LinkedIn account connected!"
  rescue StandardError => e
    Rails.logger.error("[SocialAuthController] LinkedIn callback error: #{e.message}")
    redirect_to social_auth_return_path, alert: "LinkedIn authentication failed. Please try again."
  ensure
    session.delete(:linkedin_oauth_state)
  end

  # X OAuth for org account (admin-only)
  def x_org
    unless current_user.admin?
      redirect_to root_path, alert: "Only admins can connect org X accounts."
      return
    end

    org = Organization.find_by(id: params[:org_id])
    unless org
      redirect_to root_path, alert: "Organization not found."
      return
    end

    verifier = SecureRandom.urlsafe_base64(32)
    challenge = Base64.urlsafe_encode64(Digest::SHA256.digest(verifier), padding: false)
    state = SecureRandom.hex(16)

    session[:x_oauth_verifier] = verifier
    session[:x_oauth_state] = state
    session[:x_org_id] = org.id
    session[:social_auth_return_to] = request.referer

    oauth_params = {
      response_type: "code",
      client_id: x_client_id,
      redirect_uri: social_auth_x_org_callback_url,
      scope: "tweet.read tweet.write media.write users.read offline.access block.read",
      state: state,
      code_challenge: challenge,
      code_challenge_method: "S256"
    }

    redirect_to "https://x.com/i/oauth2/authorize?#{oauth_params.to_query}", allow_other_host: true
  end

  def x_org_callback
    if params[:error].present?
      redirect_to social_auth_return_path, alert: "X org authentication failed: #{params[:error]}"
      return
    end

    if params[:state] != session[:x_oauth_state]
      redirect_to social_auth_return_path, alert: "X org authentication failed: invalid state"
      return
    end

    org = Organization.find_by(id: session[:x_org_id])
    unless org
      redirect_to social_auth_return_path, alert: "Organization not found."
      return
    end

    token_response = exchange_x_code_for_org(params[:code])
    access_token = token_response["access_token"]

    user_info = fetch_x_user_info(access_token)

    # Soft-disconnect any existing active org X connection for this org
    org.social_connections.active.where(provider: "x").find_each(&:soft_disconnect!)

    # Create org connection (user_id = connecting admin for audit)
    org.social_connections.create!(
      user: current_user,
      provider: "x",
      uid: user_info["id"],
      username: user_info["username"],
      display_name: user_info["name"],
      profile_url: "https://x.com/#{user_info['username']}",
      profile_image_url: user_info["profile_image_url"],
      raw_data: { "user_info" => user_info, "token_response" => token_response.except("access_token", "refresh_token") },
      access_token: token_response["access_token"],
      refresh_token: token_response["refresh_token"],
      token_expires_at: Time.current + (token_response["expires_in"] || 7200).seconds,
      verified_at: Time.current
    )

    redirect_to social_auth_return_path, notice: "Org X account @#{user_info['username']} connected!"
  rescue StandardError => e
    Rails.logger.error("[SocialAuthController] X org callback error: #{e.message}")
    redirect_to social_auth_return_path, alert: "X org authentication failed. Please try again."
  ensure
    session.delete(:x_oauth_verifier)
    session.delete(:x_oauth_state)
    session.delete(:x_org_id)
  end

  def disconnect
    provider = params[:provider]
    connection = current_user.social_connections.active.find_by(provider: provider)
    if connection
      connection.soft_disconnect!
      redirect_back fallback_location: account_path, notice: "#{provider.titleize} account disconnected."
    else
      redirect_back fallback_location: account_path, alert: "No #{provider.titleize} account connected."
    end
  end

  private

  def social_auth_return_path
    session.delete(:social_auth_return_to) || membership_path
  end

  # Release a social identity (provider + uid) from any user who currently holds it.
  # Called before create! so the partial unique index on (provider, uid) won't conflict.
  #
  #   User B connects X uid "123"
  #           │
  #           ▼
  #   release_social_identity("x", "123")
  #           │
  #           ▼
  #   User A's active conn with uid "123" → soft_disconnect!
  #   (tokens cleared, disconnected_at set, audit trail preserved)
  #           │
  #           ▼
  #   User B's create! succeeds (unique index clear)
  #
  def release_social_identity(provider:, uid:)
    SocialConnection.active.where(provider: provider, uid: uid).find_each do |conn|
      Rails.logger.info("[SocialAuthController] Releasing #{provider} uid=#{uid} from user ##{conn.user_id} for user ##{current_user.id}")
      conn.soft_disconnect!
    end
  end

  def clear_screening_snapshot(provider)
    screening = current_user.applicant_screening
    return unless screening&.profile_snapshot&.key?(provider)
    snapshot = screening.profile_snapshot

    # Archive the old snapshot so CrustData enrichment data isn't lost on reconnect.
    # The screening service will re-fetch fresh data, but if enrichment fails,
    # the admin can still see the previous data in the archived snapshot.
    old_data = snapshot.delete(provider)
    if old_data.present? && !old_data.key?("error")
      snapshot["#{provider}_previous"] = old_data
    end

    screening.update!(profile_snapshot: snapshot)
  end

  # ─── X OAuth helpers ───────────────────────────────────────

  def x_client_id
    Rails.application.credentials.dig(:x, :oauth_client_id)
  end

  def x_client_secret
    Rails.application.credentials.dig(:x, :oauth_client_secret)
  end

  def exchange_x_code(code)
    uri = URI("https://api.x.com/2/oauth2/token")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/x-www-form-urlencoded"
    request.basic_auth(x_client_id, x_client_secret)
    request.set_form_data(
      grant_type: "authorization_code",
      code: code,
      redirect_uri: social_auth_x_callback_url,
      code_verifier: session[:x_oauth_verifier]
    )

    response = http.request(request)
    JSON.parse(response.body)
  end

  def exchange_x_code_for_org(code)
    uri = URI("https://api.x.com/2/oauth2/token")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/x-www-form-urlencoded"
    request.basic_auth(x_client_id, x_client_secret)
    request.set_form_data(
      grant_type: "authorization_code",
      code: code,
      redirect_uri: social_auth_x_org_callback_url,
      code_verifier: session[:x_oauth_verifier]
    )

    response = http.request(request)
    JSON.parse(response.body)
  end

  def fetch_x_user_info(access_token)
    uri = URI("https://api.x.com/2/users/me")
    uri.query = URI.encode_www_form("user.fields" => "id,name,username,description,profile_image_url,public_metrics,verified_type")

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = Net::HTTP::Get.new(uri)
    request["Authorization"] = "Bearer #{access_token}"

    response = http.request(request)
    JSON.parse(response.body)["data"]
  end

  # ─── LinkedIn OAuth helpers ────────────────────────────────

  def linkedin_client_id
    Rails.application.credentials.dig(:linkedin, :client_id)
  end

  def linkedin_client_secret
    Rails.application.credentials.dig(:linkedin, :client_secret)
  end

  def exchange_linkedin_code(code)
    uri = URI("https://www.linkedin.com/oauth/v2/accessToken")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/x-www-form-urlencoded"
    request.set_form_data(
      grant_type: "authorization_code",
      code: code,
      redirect_uri: social_auth_linkedin_callback_url,
      client_id: linkedin_client_id,
      client_secret: linkedin_client_secret
    )

    response = http.request(request)
    JSON.parse(response.body)
  end

  def fetch_linkedin_user_info(access_token)
    uri = URI("https://api.linkedin.com/v2/userinfo")

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = Net::HTTP::Get.new(uri)
    request["Authorization"] = "Bearer #{access_token}"

    response = http.request(request)
    JSON.parse(response.body)
  end

  # Fetch profile details from LinkedIn /rest/identityMe endpoint.
  # Requires r_profile_basicinfo scope. Returns a redirect-style profile URL
  # (/profile-thirdparty-redirect/...) which bounces to the real profile when clicked.
  # Per LinkedIn ToS, we store it as-is — do NOT follow/resolve the redirect.
  # Returns { profile_url:, profile_data: } or { profile_url: nil, profile_data: nil }.
  def fetch_linkedin_basic_profile(access_token)
    uri = URI("https://api.linkedin.com/rest/identityMe")

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = Net::HTTP::Get.new(uri)
    request["Authorization"] = "Bearer #{access_token}"
    request["LinkedIn-Version"] = "202510"

    response = http.request(request)

    unless response.is_a?(Net::HTTPSuccess)
      Rails.logger.warn("[SocialAuthController] LinkedIn /rest/identityMe failed: #{response.code} #{response.body.truncate(500)}")
      return { profile_url: nil, profile_data: nil }
    end

    data = JSON.parse(response.body)
    Rails.logger.info("[SocialAuthController] LinkedIn /rest/identityMe success, keys: #{data.keys}")

    profile_url = data.dig("basicInfo", "profileUrl")
    { profile_url: profile_url, profile_data: data }
  rescue StandardError => e
    Rails.logger.warn("[SocialAuthController] LinkedIn /rest/identityMe error: #{e.message}")
    { profile_url: nil, profile_data: nil }
  end
end
