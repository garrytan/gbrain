# Rack middleware that proxies PostHog requests through our domain.
#
# Ad blockers block requests to us.i.posthog.com. By routing through /s/*,
# requests look like first-party traffic and bypass blockers.
#
#   /s/static/* → us-assets.i.posthog.com/static/*  (JS SDK)
#   /s/*        → us.i.posthog.com/*                 (event ingestion)
#
require "net/http"
require "uri"

class PosthogProxyMiddleware
  ASSET_HOST = "us-assets.i.posthog.com"
  INGEST_HOST = "us.i.posthog.com"
  PATH_PREFIX = "/s"
  STATIC_PREFIX = "/s/static/"
  TIMEOUT = 5

  # Headers safe to forward upstream (no cookies, no auth)
  FORWARDED_HEADERS = %w[
    Content-Type Accept Accept-Encoding User-Agent Origin
  ].freeze

  def initialize(app)
    @app = app
  end

  def call(env)
    path = env["PATH_INFO"]
    return @app.call(env) unless path == PATH_PREFIX || path.start_with?("#{PATH_PREFIX}/")

    begin
      proxy_and_respond(env, path)
    rescue StandardError => e
      Rails.logger.warn("[PosthogProxy] Unexpected error: #{e.class} - #{e.message}")
      [502, { "Content-Type" => "text/plain" }, ["Bad Gateway"]]
    end
  end

  private

  def proxy_and_respond(env, path)
    if path.start_with?(STATIC_PREFIX)
      target_host = ASSET_HOST
      target_path = path.delete_prefix(PATH_PREFIX)
    else
      target_host = INGEST_HOST
      target_path = path.delete_prefix(PATH_PREFIX)
      target_path = "/" if target_path.empty?
    end

    query = env["QUERY_STRING"]
    target_path = "#{target_path}?#{query}" if query && !query.empty?

    proxy_request(env, target_host, target_path)
  end

  def proxy_request(env, host, path)
    uri = URI::HTTPS.build(host: host, path: path.split("?").first, query: path.split("?")[1])

    http = Net::HTTP.new(uri.host, 443)
    http.use_ssl = true
    http.open_timeout = TIMEOUT
    http.read_timeout = TIMEOUT
    http.write_timeout = TIMEOUT

    request = build_request(env, uri)
    response = http.request(request)

    [
      response.code.to_i,
      forward_response_headers(response),
      [response.body || ""]
    ]
  rescue Net::OpenTimeout, Net::ReadTimeout, Errno::ECONNREFUSED, Errno::ECONNRESET, SocketError => e
    Rails.logger.warn("[PosthogProxy] Upstream error: #{e.class} - #{e.message} (#{host}#{path})")
    [502, { "Content-Type" => "text/plain" }, ["Bad Gateway"]]
  end

  def build_request(env, uri)
    method = env["REQUEST_METHOD"]
    request = case method
    when "POST" then Net::HTTP::Post.new(uri)
    when "GET"  then Net::HTTP::Get.new(uri)
    when "OPTIONS" then Net::HTTP::Options.new(uri)
    else Net::HTTP::Get.new(uri)
    end

    # Forward safe headers
    FORWARDED_HEADERS.each do |header|
      rack_key = "HTTP_#{header.upcase.tr('-', '_')}"
      # Content-Type is in CONTENT_TYPE, not HTTP_CONTENT_TYPE
      rack_key = "CONTENT_TYPE" if header == "Content-Type"
      value = env[rack_key]
      request[header] = value if value
    end

    # Forward real client IP for PostHog GeoIP (same pattern as Rack::Attack)
    client_ip = env["HTTP_FLY_CLIENT_IP"] || env["REMOTE_ADDR"]
    request["X-Forwarded-For"] = client_ip if client_ip

    # Forward request body for POST
    if method == "POST" && env["rack.input"]
      body = env["rack.input"].read
      env["rack.input"].rewind
      request.body = body
    end

    request
  end

  def forward_response_headers(response)
    headers = {}
    %w[Content-Type Cache-Control Content-Encoding Access-Control-Allow-Origin].each do |key|
      headers[key] = response[key] if response[key]
    end
    headers
  end
end
