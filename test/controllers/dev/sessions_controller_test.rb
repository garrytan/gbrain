require "test_helper"

class Dev::SessionsControllerTest < ActionDispatch::IntegrationTest
  TOOLS_KEY = "test-tools-api-key-for-dev"

  setup do
    # Dev routes are gated by DevToolbarHelper.enabled? which is false in test.
    # Draw the route temporarily for these tests.
    Rails.application.routes.draw do
      get "dev/api_key", to: "dev/sessions#api_key"
    end

    original_credentials = Rails.application.credentials
    mock_credentials = Object.new
    mock_credentials.define_singleton_method(:dig) do |*args|
      if args == [:api, :tools_key]
        TOOLS_KEY
      else
        original_credentials.dig(*args)
      end
    end
    Rails.application.stubs(:credentials).returns(mock_credentials)
    DevToolbarHelper.stubs(:enabled?).returns(true)
  end

  teardown do
    Rails.application.reload_routes!
  end

  # ─────────────────────────────────────────────────────────
  # GET /dev/api_key
  # ─────────────────────────────────────────────────────────

  test "returns tools API key as plain text" do
    get "/dev/api_key"
    assert_response :ok
    assert_equal "text/plain", response.media_type
    assert_equal TOOLS_KEY, response.body
  end

  test "returns 404 when tools_key is not configured" do
    original_credentials = Rails.application.credentials
    empty_credentials = Object.new
    empty_credentials.define_singleton_method(:dig) { |*_args| nil }
    Rails.application.stubs(:credentials).returns(empty_credentials)

    get "/dev/api_key"
    assert_response :not_found
    assert_includes response.body, "No api.tools_key"
  end

  test "does not require authentication" do
    # No session, no cookies, no auth header — should still work
    get "/dev/api_key"
    assert_response :ok
    assert_equal TOOLS_KEY, response.body
  end

  test "does not require outlet context" do
    # Plain HTTP request with no host/outlet headers — should not blow up
    get "/dev/api_key", headers: { "HOST" => "127.0.0.1" }
    assert_response :ok
  end

  # ─────────────────────────────────────────────────────────
  # request.local? gate — the real second wall on top of
  # DevToolbarHelper.enabled?. Even if the helper is somehow
  # tricked into returning true, a non-localhost client must
  # still be rejected.
  # ─────────────────────────────────────────────────────────

  test "returns 404 when DevToolbarHelper.enabled? is false" do
    DevToolbarHelper.unstub(:enabled?)
    DevToolbarHelper.stubs(:enabled?).returns(false)
    get "/dev/api_key"
    assert_response :not_found
  end

  test "returns 404 when request comes from a non-local IP" do
    # Simulate a real-internet client behind a proxy. ActionDispatch::RemoteIp
    # honors X-Forwarded-For from trusted proxies, so request.remote_ip
    # resolves to the public client IP and request.local? is false.
    get "/dev/api_key", headers: {
      "HTTP_X_FORWARDED_FOR" => "203.0.113.42",
      "REMOTE_ADDR" => "203.0.113.42"
    }
    assert_response :not_found,
      "non-localhost client must NOT reach the dev toolbar even with helper enabled"
  end
end
