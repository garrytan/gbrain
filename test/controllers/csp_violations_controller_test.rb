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
end
