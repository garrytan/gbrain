# Unified oEmbed client for Instagram, TikTok, and Threads
#
# oEmbed returns structured metadata (HTML embed, title, author, thumbnail)
# without needing full page scraping. Each platform has its own endpoint:
#
#   TikTok:    https://www.tiktok.com/oembed  (no auth)
#   Threads:   https://graph.threads.net/v1.0/threads_oembed  (requires Meta app token)
#   Instagram: https://graph.facebook.com/v21.0/instagram_oembed  (requires Meta app token)
#
# Usage:
#   result = OembedService.new(verbose: true).fetch(url, platform: :tiktok)
#   # => { success: true, html: "...", title: "...", author_name: "...", thumbnail_url: "..." }
#
# Security: Raw oEmbed HTML is NEVER rendered. Caption text is extracted via
# ActionView::Base.full_sanitizer (strip all HTML tags).
#
class OembedService
  include VerboseLogging

  class Error < StandardError; end
  class AuthError < Error; end

  PLATFORMS = {
    tiktok: {
      endpoint: "https://www.tiktok.com/oembed",
      auth: false
    },
    threads: {
      endpoint: "https://graph.threads.net/v1.0/threads_oembed",
      auth: true
    },
    instagram: {
      endpoint: "https://graph.facebook.com/v21.0/instagram_oembed",
      auth: true
    }
  }.freeze

  attr_reader :verbose

  def initialize(verbose: false)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Fetch oEmbed data for a social media URL
  #
  # Returns hash:
  #   { success: true, html:, title:, author_name:, author_url:, thumbnail_url:, thumbnail_width:, thumbnail_height: }
  #   { success: false, error: "..." }
  def fetch(url, platform:)
    config = PLATFORMS[platform]
    raise ArgumentError, "Unknown platform: #{platform}" unless config

    log "[OembedService].fetch - #{platform} #{url.truncate(60)}"

    if config[:auth] && !access_token_available?
      raise AuthError, "Meta access token not configured for #{platform} oEmbed"
    end

    response = call_oembed_api(url, config)
    parse_response(response, platform)
  rescue Faraday::TimeoutError => e
    indent { log "[OembedService].fetch - timeout: #{e.message}" }
    { success: false, error: "Timeout fetching oEmbed for #{platform}" }
  rescue Faraday::ConnectionFailed => e
    indent { log "[OembedService].fetch - connection failed: #{e.message}" }
    { success: false, error: "Connection failed for #{platform} oEmbed" }
  rescue Faraday::ParsingError => e
    indent { log "[OembedService].fetch - parsing error: #{e.message}" }
    { success: false, error: "Invalid response from #{platform} oEmbed" }
  rescue AuthError
    raise  # Let auth errors propagate (caller needs to handle)
  rescue => e
    indent { log "[OembedService].fetch - unexpected error: #{e.class}: #{e.message}" }
    { success: false, error: "#{e.class}: #{e.message}" }
  end

  # Extract plain text caption from oEmbed HTML
  # Strips ALL HTML tags — used for storing as raw_content
  def self.extract_caption_from_html(html)
    return "" if html.blank?

    ActionView::Base.full_sanitizer.sanitize(html).strip
  end

  private

  def call_oembed_api(url, config)
    conn = Faraday.new do |f|
      f.request :json
      f.response :json
      f.adapter Faraday.default_adapter
      f.options.timeout = 15
      f.options.open_timeout = 10
    end

    conn.get(config[:endpoint]) do |req|
      req.params["url"] = url
      if config[:auth]
        req.params["access_token"] = meta_access_token
      end
    end
  end

  def parse_response(response, platform)
    case response.status
    when 200
      body = response.body

      indent { log "[OembedService].fetch - success, author=#{body['author_name']}" }

      {
        success: true,
        html: body["html"],
        title: body["title"],
        author_name: body["author_name"],
        author_url: body["author_url"],
        thumbnail_url: body["thumbnail_url"],
        thumbnail_width: body["thumbnail_width"],
        thumbnail_height: body["thumbnail_height"],
        provider_name: body["provider_name"]
      }
    when 400
      indent { log "[OembedService].fetch - 400 bad request" }
      { success: false, error: "Invalid URL for #{platform} oEmbed (400)" }
    when 401, 403
      indent { log "[OembedService].fetch - #{response.status} auth error" }
      { success: false, error: "Authentication failed for #{platform} oEmbed (#{response.status})" }
    when 404
      indent { log "[OembedService].fetch - 404 not found" }
      { success: false, error: "Content not found on #{platform} (404)" }
    when 429
      indent { log "[OembedService].fetch - 429 rate limited" }
      { success: false, error: "Rate limited by #{platform} oEmbed API (429)" }
    else
      indent { log "[OembedService].fetch - unexpected status #{response.status}" }
      { success: false, error: "#{platform} oEmbed returned #{response.status}" }
    end
  end

  def meta_access_token
    @meta_access_token ||= begin
      app_id = Rails.application.credentials.dig(:meta, :app_id) || ENV["META_APP_ID"]
      client_token = Rails.application.credentials.dig(:meta, :client_token) || ENV["META_CLIENT_TOKEN"]

      "#{app_id}|#{client_token}"
    end
  end

  def access_token_available?
    app_id = Rails.application.credentials.dig(:meta, :app_id) || ENV["META_APP_ID"]
    client_token = Rails.application.credentials.dig(:meta, :client_token) || ENV["META_CLIENT_TOKEN"]

    app_id.present? && client_token.present?
  end
end
