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
end
