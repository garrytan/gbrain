# frozen_string_literal: true

require "test_helper"
require "ostruct"

class HttpErrorMetadataTest < ActiveSupport::TestCase
  test "build with HTTP response captures status and headers" do
    response = OpenStruct.new(
      status: 403,
      headers: {
        "cf-ray" => "abc123",
        "server" => "cloudflare",
        "content-type" => "text/html"
      },
      body: "<html>Access Denied</html>"
    )

    metadata = HttpErrorMetadata.build(
      response: response,
      request_url: "https://example.com/image.jpg"
    )

    assert_equal 403, metadata[:http_status]
    assert_equal "https://example.com/image.jpg", metadata[:request_url]
    assert_equal "cloudflare_block", metadata[:error_type]
    assert_includes metadata[:response_body_preview], "Access Denied"
    assert_equal "abc123", metadata[:response_headers]["cf-ray"]
    assert_equal "cloudflare", metadata[:response_headers]["server"]
  end

  test "build with exception captures error type" do
    exception = Timeout::Error.new("execution expired")

    metadata = HttpErrorMetadata.build(
      exception: exception,
      request_url: "https://example.com/slow"
    )

    assert_equal "timeout", metadata[:error_type]
    assert_equal "Timeout::Error", metadata[:exception_class]
    assert_equal "execution expired", metadata[:exception_message]
  end

  test "build with connection error" do
    exception = Errno::ECONNREFUSED.new("Connection refused")

    metadata = HttpErrorMetadata.build(
      exception: exception,
      request_url: "https://example.com/down"
    )

    assert_equal "connection_failed", metadata[:error_type]
  end

  test "build with SSL error" do
    exception = OpenSSL::SSL::SSLError.new("certificate verify failed")

    metadata = HttpErrorMetadata.build(
      exception: exception,
      request_url: "https://example.com/ssl"
    )

    assert_equal "ssl_error", metadata[:error_type]
  end

  test "classify_error detects cloudflare block by header" do
    response = OpenStruct.new(
      status: 403,
      headers: { "cf-mitigated" => "challenge" },
      body: ""
    )

    metadata = HttpErrorMetadata.build(response: response, request_url: "https://test.com")
    assert_equal "cloudflare_block", metadata[:error_type]
  end

  test "classify_error detects captcha by body content" do
    response = OpenStruct.new(
      status: 403,
      headers: {},
      body: "<html><title>CAPTCHA</title></html>"
    )

    metadata = HttpErrorMetadata.build(response: response, request_url: "https://test.com")
    assert_equal "captcha", metadata[:error_type]
  end

  test "classify_error detects rate limit" do
    response = OpenStruct.new(
      status: 429,
      headers: { "retry-after" => "60" },
      body: "Too many requests"
    )

    metadata = HttpErrorMetadata.build(response: response, request_url: "https://test.com")
    assert_equal "rate_limit", metadata[:error_type]
    assert_equal "60", metadata[:response_headers]["retry-after"]
  end

  test "classify_error detects server errors" do
    [500, 502, 503, 504].each do |status|
      response = OpenStruct.new(status: status, headers: {}, body: "Error")
      metadata = HttpErrorMetadata.build(response: response, request_url: "https://test.com")
      assert_includes %w[server_error bad_gateway service_unavailable gateway_timeout], metadata[:error_type],
        "Expected server error type for status #{status}"
    end
  end

  test "from_firecrawl captures error details" do
    metadata = HttpErrorMetadata.from_firecrawl(
      firecrawl_response: {
        "success" => false,
        "error" => "403 Forbidden - access denied"
      },
      request_url: "https://example.com/article"
    )

    assert_equal "access_denied", metadata[:error_type]
    assert_equal "https://example.com/article", metadata[:request_url]
    assert_includes metadata[:firecrawl_error], "403 Forbidden"
  end

  test "from_firecrawl detects cloudflare block" do
    metadata = HttpErrorMetadata.from_firecrawl(
      firecrawl_response: {
        "success" => false,
        "error" => "Cloudflare challenge page detected"
      },
      request_url: "https://example.com/blocked"
    )

    assert_equal "cloudflare_block", metadata[:error_type]
  end

  test "sanitize_headers filters sensitive headers" do
    headers = {
      "cf-ray" => "abc123",
      "authorization" => "Bearer secret123",
      "cookie" => "session=private",
      "server" => "nginx",
      "x-request-id" => "req-456"
    }

    sanitized = HttpErrorMetadata.sanitize_headers(headers)

    assert_equal "abc123", sanitized["cf-ray"]
    assert_equal "nginx", sanitized["server"]
    assert_equal "req-456", sanitized["x-request-id"]
    assert_nil sanitized["authorization"]
    assert_nil sanitized["cookie"]
  end

  test "truncates long body and URL" do
    long_body = "x" * 5000
    long_url = "https://example.com/" + "a" * 3000

    response = OpenStruct.new(status: 500, headers: {}, body: long_body)
    metadata = HttpErrorMetadata.build(response: response, request_url: long_url)

    assert metadata[:response_body_preview].length <= 1000
    assert metadata[:request_url].length <= 2000
  end

  test "includes retry attempt in extra" do
    metadata = HttpErrorMetadata.build(
      request_url: "https://test.com",
      extra: { retry_attempt: 3 }
    )

    assert_equal 3, metadata[:retry_attempt]
  end
end
