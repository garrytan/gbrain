class SocialConnection < ApplicationRecord
  # == Data Documentation ==
  # Links a User to an external social account (X, Google, LinkedIn).
  #
  # == Key Columns ==
  # user_id: integer.
  # provider: string.
  # uid: string.
  # username: string (nullable).
  # display_name: string (nullable).
  # profile_url: string (nullable).
  # profile_image_url: string (nullable).
  # raw_data: jsonb (nullable).
  # verified_at: datetime.
  # disconnected_at: datetime (nullable).
  # access_token: text (nullable).
  # refresh_token: text (nullable).
  # token_expires_at: datetime (nullable).
  # organization_id: integer (nullable).

  belongs_to :user
  belongs_to :organization, optional: true

  encrypts :access_token
  encrypts :refresh_token

  PROVIDERS = %w[x linkedin meta].freeze

  validates :provider, presence: true, inclusion: { in: PROVIDERS }
  validates :uid, presence: true
  validates :verified_at, presence: true
  validates :provider, uniqueness: { scope: :user_id, conditions: -> { where(disconnected_at: nil, organization_id: nil) } }, if: -> { disconnected_at.nil? && organization_id.nil? }
  validates :uid, uniqueness: { scope: :provider, conditions: -> { where(disconnected_at: nil) } }, if: -> { disconnected_at.nil? }

  scope :active, -> { where(disconnected_at: nil) }
  scope :disconnected, -> { where.not(disconnected_at: nil) }
  scope :x, -> { where(provider: "x") }
  scope :linkedin, -> { where(provider: "linkedin") }
  scope :org, -> { where.not(organization_id: nil) }
  scope :personal, -> { where(organization_id: nil) }

  def active? = disconnected_at.nil?
  def disconnected? = disconnected_at.present?

  # ─────────────────────────────────────────────────────────
  # X Premium / Character Limits
  #
  # X API v2 verified_type → char limit mapping:
  #   nil (standard)    → 280
  #   "blue" (Premium)  → 4,000
  #   "business"        → 25,000
  #   "government"      → 4,000
  # ─────────────────────────────────────────────────────────

  X_CHAR_LIMITS = { nil => 280, "blue" => 4_000, "business" => 25_000, "government" => 4_000 }.freeze

  def x_verified_type
    raw_data&.dig("user_info", "verified_type")
  end

  def x_char_limit
    X_CHAR_LIMITS[x_verified_type] || 280
  end

  def x_premium?
    x_verified_type.present?
  end

  # Lazy one-time backfill: re-fetch X user info to capture verified_type
  # for connections created before we started requesting that field.
  # No-ops if already fetched or if token is nil.
  def backfill_x_user_info!(token)
    return if token.nil?
    return if raw_data&.dig("user_info", "verified_type_fetched")

    user_info = XApiService.new.fetch_me(token: token)
    return unless user_info

    merged = (raw_data || {}).deep_dup
    merged["user_info"] = (merged["user_info"] || {}).merge(user_info)
    merged["user_info"]["verified_type_fetched"] = true
    update!(raw_data: merged)
  rescue => e
    Rails.logger.warn("[SocialConnection] backfill_x_user_info! failed for ##{id}: #{e.message}")
  end

  def soft_disconnect!
    update!(disconnected_at: Time.current, access_token: nil, refresh_token: nil, token_expires_at: nil)
  end

  def token_expired?
    token_expires_at.nil? || token_expires_at < 30.seconds.from_now
  end

  # Returns a valid access token, auto-refreshing if expired.
  # Returns nil if no token stored, connection disconnected, or refresh fails.
  def fresh_access_token!
    return nil unless active?
    return nil if access_token.blank?
    return access_token unless token_expired?
    return nil if refresh_token.blank?

    refresh_x_token!
  end

  private

  def refresh_x_token!
    uri = URI("https://api.x.com/2/oauth2/token")
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 10
    http.read_timeout = 10

    client_id = Rails.application.credentials.dig(:x, :oauth_client_id)
    client_secret = Rails.application.credentials.dig(:x, :oauth_client_secret)

    request = Net::HTTP::Post.new(uri)
    request["Content-Type"] = "application/x-www-form-urlencoded"
    request.basic_auth(client_id, client_secret)
    request.set_form_data(
      grant_type: "refresh_token",
      refresh_token: refresh_token
    )

    response = http.request(request)
    body = JSON.parse(response.body)

    if response.is_a?(Net::HTTPSuccess) && body["access_token"]
      update!(
        access_token: body["access_token"],
        refresh_token: body["refresh_token"],
        token_expires_at: Time.current + (body["expires_in"] || 7200).seconds
      )
      body["access_token"]
    else
      error_desc = body["error_description"] || body["error"]
      Rails.logger.warn("[SocialConnection] Token refresh failed for ##{id}: #{error_desc}")

      if body["error"] == "invalid_grant"
        # Refresh token confirmed revoked/expired — wipe everything, user must re-authorize
        Rails.logger.warn("[SocialConnection] Refresh token invalid for ##{id}, wiping credentials")
        update!(access_token: nil, refresh_token: nil, token_expires_at: nil)
      else
        # Transient error (server_error, temporarily_unavailable, etc.)
        # Keep refresh_token so next attempt can retry
        update!(access_token: nil, token_expires_at: nil)
      end
      nil
    end
  rescue StandardError => e
    Rails.logger.warn("[SocialConnection] Token refresh error for ##{id}: #{e.class} #{e.message}")
    nil
  end
end
