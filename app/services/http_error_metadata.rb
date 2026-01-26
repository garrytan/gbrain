# frozen_string_literal: true

require "ostruct"

# Helper module to build structured error metadata from HTTP responses.
# Used by ContentMediaProcessor and FirecrawlService to capture debugging info.
module HttpErrorMetadata
  module_function

  # Build error metadata from a Faraday response or exception
  # @param response [Faraday::Response, nil] The HTTP response if available
  # @param exception [Exception, nil] The exception that was raised
  # @param request_url [String] The URL that was requested
  # @param extra [Hash] Additional metadata to include
  # @return [Hash] Structured error metadata
  def build(response: nil, exception: nil, request_url: nil, extra: {})
    metadata = {
      timestamp: Time.current.iso8601,
      request_url: request_url&.truncate(2000),
      retry_attempt: extra[:retry_attempt]
    }

    if response
      metadata.merge!(
        http_status: response.status,
        response_headers: sanitize_headers(response.headers),
        response_body_preview: response.body.to_s.truncate(1000),
        error_type: classify_error(response.status, response.body, response.headers)
      )
    end

    if exception
      metadata[:exception_class] = exception.class.name
      metadata[:exception_message] = exception.message.to_s.truncate(500)

      # For network errors without response
      metadata[:error_type] ||= classify_exception(exception)
    end

    metadata.merge!(extra.except(:retry_attempt))
    metadata.compact
  end

  # Build error metadata from a Firecrawl API response
  # @param firecrawl_response [Hash] The parsed JSON response from Firecrawl
  # @param request_url [String] The URL that was being crawled
  # @param extra [Hash] Additional metadata
  # @return [Hash] Structured error metadata
  def from_firecrawl(firecrawl_response:, request_url:, extra: {})
    metadata = {
      timestamp: Time.current.iso8601,
      request_url: request_url&.truncate(2000),
      error_type: "firecrawl_error",
      firecrawl_success: firecrawl_response["success"],
      firecrawl_error: firecrawl_response["error"]&.truncate(500)
    }

    # Check for specific error patterns
    error_msg = firecrawl_response["error"].to_s.downcase
    if error_msg.include?("403") || error_msg.include?("forbidden")
      metadata[:error_type] = "access_denied"
    elsif error_msg.include?("404") || error_msg.include?("not found")
      metadata[:error_type] = "not_found"
    elsif error_msg.include?("timeout")
      metadata[:error_type] = "timeout"
    elsif error_msg.include?("rate") || error_msg.include?("429")
      metadata[:error_type] = "rate_limit"
    elsif error_msg.include?("cloudflare") || error_msg.include?("captcha")
      metadata[:error_type] = "cloudflare_block"
    end

    metadata.merge!(extra)
    metadata.compact
  end

  # Sanitize headers to remove sensitive info and keep relevant debugging headers
  def sanitize_headers(headers)
    return {} unless headers

    keep_headers = %w[
      server content-type x-request-id x-correlation-id
      cf-ray cf-cache-status cf-mitigated
      x-ratelimit-limit x-ratelimit-remaining x-ratelimit-reset
      retry-after www-authenticate
      x-frame-options x-content-type-options
      date age cache-control
    ]

    headers.to_h.slice(*keep_headers).transform_keys(&:downcase)
  end

  # Classify error type based on status code, body, and headers
  def classify_error(status, body, headers)
    body_str = body.to_s.downcase
    server = headers&.dig("server")&.to_s&.downcase || ""

    case status
    when 400
      "bad_request"
    when 401
      "unauthorized"
    when 403
      if headers&.dig("cf-mitigated") || body_str.include?("cloudflare") || server.include?("cloudflare")
        "cloudflare_block"
      elsif body_str.include?("captcha") || body_str.include?("challenge")
        "captcha"
      else
        "access_denied"
      end
    when 404
      "not_found"
    when 429
      "rate_limit"
    when 500
      "server_error"
    when 502
      "bad_gateway"
    when 503
      "service_unavailable"
    when 504
      "gateway_timeout"
    else
      status >= 500 ? "server_error" : "client_error"
    end
  end

  # Classify error type from exception (when no response available)
  def classify_exception(exception)
    case exception
    when Faraday::TimeoutError, Timeout::Error, Net::ReadTimeout, Net::OpenTimeout
      "timeout"
    when Faraday::ConnectionFailed, Errno::ECONNREFUSED, Errno::ECONNRESET
      "connection_failed"
    when OpenSSL::SSL::SSLError
      "ssl_error"
    when SocketError
      "dns_error"
    else
      "unknown_error"
    end
  end
end
