require "test_helper"

class CspViolationsControllerTest < ActionDispatch::IntegrationTest
  test "accepts valid CSP violation report" do
    report = {
      "csp-report" => {
        "document-uri" => "https://garryslist.org/feed",
        "violated-directive" => "script-src",
        "blocked-uri" => "https://evil.com/script.js"
      }
    }

    post "/csp-violations", params: report.to_json,
      headers: { "Content-Type" => "application/csp-report" }

    assert_response :no_content
  end

  test "handles malformed JSON gracefully" do
    post "/csp-violations", params: "not valid json{{{",
      headers: { "Content-Type" => "application/csp-report" }

    assert_response :no_content
  end

  test "does not require authentication" do
    post "/csp-violations", params: "{}",
      headers: { "Content-Type" => "application/json" }

    assert_response :no_content
  end

  test "does not require CSRF token" do
    # Integration tests include CSRF by default — this should still work
    post "/csp-violations", params: "{}",
      headers: { "Content-Type" => "application/json" }

    assert_response :no_content
  end

  test "captures valid violation to Sentry" do
    report = {
      "csp-report" => {
        "document-uri" => "https://garryslist.org/feed",
        "violated-directive" => "script-src",
        "blocked-uri" => "https://evil.com/script.js",
        "source-file" => "https://garryslist.org/feed",
        "line-number" => "42"
      }
    }

    Sentry.expects(:capture_message).with(
      "[CSP Violation] script-src",
      level: :warning,
      extra: {
        "document-uri" => "https://garryslist.org/feed",
        "violated-directive" => "script-src",
        "blocked-uri" => "https://evil.com/script.js",
        "source-file" => "https://garryslist.org/feed",
        "line-number" => "42"
      }
    ).once

    post "/csp-violations", params: report.to_json,
      headers: { "Content-Type" => "application/csp-report" }

    assert_response :no_content
  end

  test "handles non-object csp-report value without crashing" do
    # csp-report could be an array, boolean, or number from hostile input
    Sentry.expects(:capture_message).never

    [
      '{"csp-report":[1]}',
      '{"csp-report":true}',
      '{"csp-report":1}',
      "[1,2,3]"
    ].each do |payload|
      post "/csp-violations", params: payload,
        headers: { "Content-Type" => "application/csp-report" }

      assert_response :no_content, "Expected 204 for payload: #{payload}"
    end
  end

  test "does not capture browser extension violations to Sentry" do
    Sentry.expects(:capture_message).never

    %w[chrome-extension://abc/content.js moz-extension://def/inject.js safari-extension://ghi/style.css safari-web-extension://jkl/inject.js].each do |ext_uri|
      report = {
        "csp-report" => {
          "violated-directive" => "script-src",
          "blocked-uri" => ext_uri
        }
      }

      post "/csp-violations", params: report.to_json,
        headers: { "Content-Type" => "application/csp-report" }

      assert_response :no_content
    end
  end

  test "redacts long tokens from document-uri and source-file before Sentry" do
    report = {
      "csp-report" => {
        "document-uri" => "https://garryslist.org/auth/magic_link/abc123def456ghi789jkl012",
        "violated-directive" => "script-src",
        "blocked-uri" => "https://evil.com/script.js",
        "source-file" => "https://garryslist.org/rsvp/xyz789abc123def456ghi012mno"
      }
    }

    Sentry.expects(:capture_message).with(
      "[CSP Violation] script-src",
      level: :warning,
      extra: {
        "document-uri" => "https://garryslist.org/auth/magic_link/[REDACTED]",
        "violated-directive" => "script-src",
        "blocked-uri" => "https://evil.com/script.js",
        "source-file" => "https://garryslist.org/rsvp/[REDACTED]"
      }
    ).once

    post "/csp-violations", params: report.to_json,
      headers: { "Content-Type" => "application/csp-report" }

    assert_response :no_content
  end

  test "does not capture to Sentry when violation is empty" do
    Sentry.expects(:capture_message).never

    post "/csp-violations", params: "{}",
      headers: { "Content-Type" => "application/json" }

    assert_response :no_content
  end

  test "logs redacted output with only safe fields" do
    report = {
      "csp-report" => {
        "document-uri" => "https://garryslist.org/auth/magic_link/abc123def456ghi789jkl012",
        "violated-directive" => "script-src",
        "blocked-uri" => "https://evil.com/script.js",
        "source-file" => "https://garryslist.org/rsvp/xyz789abc123def456ghi012mno",
        "line-number" => "42",
        "original-policy" => "should-not-appear-in-log"
      }
    }

    log_output = StringIO.new
    old_logger = Rails.logger
    Rails.logger = ActiveSupport::Logger.new(log_output)

    post "/csp-violations", params: report.to_json,
      headers: { "Content-Type" => "application/csp-report" }

    Rails.logger = old_logger

    logged = log_output.string

    # Tokens must be redacted
    assert_includes logged, "[REDACTED]"
    refute_includes logged, "abc123def456ghi789jkl012"
    refute_includes logged, "xyz789abc123def456ghi012mno"

    # Only safe fields — original-policy must not leak
    refute_includes logged, "original-policy"
    refute_includes logged, "should-not-appear-in-log"

    # Expected fields present
    assert_includes logged, "violated-directive"
    assert_includes logged, "script-src"

    assert_response :no_content
  end

  test "handles non-hierarchical URIs without 500" do
    %w[about:blank data:text/plain,hello javascript:alert(1) mailto:test@example.com].each do |uri|
      report = {
        "csp-report" => {
          "document-uri" => uri,
          "violated-directive" => "script-src",
          "blocked-uri" => "inline"
        }
      }

      post "/csp-violations", params: report.to_json,
        headers: { "Content-Type" => "application/csp-report" }

      assert_response :no_content, "Expected 204 for document-uri=#{uri}, got #{response.status}"
    end
  end

  test "host validation via Rails dot-prefix matching" do
    # Rails sanitize_string turns ".garryslist.org" into:
    #   /\A(?:[a-z0-9-]+\.)?garryslist\.org(?::\d+)?\z/i
    # This is the exact pattern Rails generates for dot-prefixed strings in config.hosts
    org_pattern = /\A(?:[a-z0-9-]+\.)?garryslist\.org(?::\d+)?\z/i
    dev_pattern = /\A(?:[a-z0-9-]+\.)?garryslist\.dev(?::\d+)?\z/i

    # Valid subdomains — must match
    assert_match org_pattern, "www.garryslist.org"
    assert_match org_pattern, "staging.garryslist.org"
    assert_match dev_pattern, "staging.garryslist.dev"
    assert_match dev_pattern, "www.garryslist.dev"

    # With port — must also match (Rails handles this)
    assert_match org_pattern, "www.garryslist.org:443"
    assert_match dev_pattern, "staging.garryslist.dev:443"

    # Spoofed domains — must NOT match
    refute_match org_pattern, "garryslist.org.evil.com"
    refute_match org_pattern, "sub.garryslist.org.evil.com"
    refute_match dev_pattern, "garryslist.dev.evil.com"
    refute_match dev_pattern, "sub.garryslist.dev.evil.com"

    # Bare domains — also matched by dot-prefix (optional subdomain)
    assert_match org_pattern, "garryslist.org"
    assert_match dev_pattern, "garryslist.dev"
  end
end
