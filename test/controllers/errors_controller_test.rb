require "test_helper"

class ErrorsControllerTest < ActionDispatch::IntegrationTest
  # Bypasses the gate/auth so logged-out visitors hitting a bad URL
  # actually see the 404 page instead of a redirect to the gate or sign-in.

  test "GET /404 renders the not_found view" do
    get "/404"
    assert_response :not_found
    assert_match(/404/, response.body)
    assert_match(/Page not found|Signal lost/i, response.body)
  end

  test "GET /404 does not require auth" do
    # Implicit — no sign-in performed. Just confirm it's not a redirect.
    get "/404"
    assert_response :not_found
    refute_match(/\A3\d\d\z/, response.code, "404 page must not redirect")
  end

  test "GET /404 renders the RA-branded template when on the RA host" do
    # The RA template lives at app/outlets/root_access/views/errors/not_found.html.erb
    # and uses "Signal lost." headline + RA palette. set_current_outlet picks
    # the outlet from request.host and prepends the outlet's view_path.
    host! Outlets::RootAccess.host

    get "/404"
    assert_response :not_found
    assert_match(/Signal lost/i, response.body, "expected RA template; got generic 404 instead")
    assert_match(/Root Access/i, response.body, "expected outlet.site_name in body")
  end

  test "GET /404 renders generic template on the GL host" do
    host! Outlets::GarrysList.host

    get "/404"
    assert_response :not_found
    assert_match(/Page not found/i, response.body)
    assert_no_match(/Signal lost/i, response.body, "RA template must not leak onto GL")
  end

  test "exceptions_app routes a bad URL to /404" do
    # config.exceptions_app = routes — a real 404 (no route match) should
    # dispatch through ErrorsController#not_found, not the static
    # public/404.html. Test env defaults to local-requests = debug pages,
    # so flip it to production-style for this test.
    original = Rails.application.env_config["action_dispatch.show_detailed_exceptions"]
    Rails.application.env_config["action_dispatch.show_detailed_exceptions"] = false
    get "/this-route-definitely-does-not-exist-#{SecureRandom.hex(4)}"
    assert_response :not_found
    assert_match(/Page not found|Signal lost/i, response.body)
  ensure
    Rails.application.env_config["action_dispatch.show_detailed_exceptions"] = original
  end

  test "404 returns JSON when requested" do
    get "/404", headers: { "Accept" => "application/json" }
    assert_response :not_found
    body = JSON.parse(response.body)
    assert_equal "not_found", body["error"]
  end

  # ─── 422 / 429 / 500 follow the same outlet-aware pattern ───────
  # Same controller, same template-lookup pipeline, same outlet branding.
  # One smoke test per status × host pair (GL default + RA themed).

  test "GET /422 renders the unprocessable_entity view on GL" do
    host! Outlets::GarrysList.host
    get "/422"
    assert_response :unprocessable_entity
    assert_match(/422/, response.body)
    assert_match(/Action rejected/i, response.body)
  end

  test "GET /422 renders the RA-themed template on RA" do
    host! Outlets::RootAccess.host
    get "/422"
    assert_response :unprocessable_entity
    assert_match(/Bad signal/i, response.body, "expected RA template — 'Bad signal.'")
    assert_match(/Root Access/i, response.body)
  end

  test "GET /429 renders the too_many_requests view on GL" do
    host! Outlets::GarrysList.host
    get "/429"
    assert_response :too_many_requests
    assert_match(/429/, response.body)
    assert_match(/Slow down/i, response.body)
  end

  test "GET /429 renders the RA-themed template on RA" do
    host! Outlets::RootAccess.host
    get "/429"
    assert_response :too_many_requests
    assert_match(/Too many transmissions/i, response.body)
  end

  test "GET /500 renders the server_error view on GL" do
    host! Outlets::GarrysList.host
    get "/500"
    assert_response :internal_server_error
    assert_match(/500/, response.body)
    assert_match(/Something broke on our end/i, response.body)
  end

  test "GET /500 renders the RA-themed template on RA" do
    host! Outlets::RootAccess.host
    get "/500"
    assert_response :internal_server_error
    assert_match(/System failure/i, response.body)
  end

  test "422 returns JSON when requested" do
    get "/422", headers: { "Accept" => "application/json" }
    assert_response :unprocessable_entity
    assert_equal "unprocessable_entity", JSON.parse(response.body)["error"]
  end
end
