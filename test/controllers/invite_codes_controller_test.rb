require "test_helper"

class InviteCodesControllerTest < ActionDispatch::IntegrationTest
  PRELAUNCH_COPY = /Enter the code/

  test "create with valid code sets signed cookie and admits subsequent GETs" do
    with_gate(code: "secretcode") do
      post invite_path, params: { code: "secretcode" }

      assert_redirected_to root_path
      assert cookies[Gated::COOKIE].present?, "expected a signed Gated::COOKIE to be set"
      refute_equal "true", cookies[Gated::COOKIE], "cookie must be signed, not the legacy literal 'true'"

      # Behavior: the gate now admits this browser.
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "create with valid code is case insensitive" do
    with_gate(code: "SecretCode") do
      post invite_path, params: { code: "SECRETCODE" }

      assert_redirected_to root_path
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "create with valid code strips whitespace" do
    with_gate(code: "secretcode") do
      post invite_path, params: { code: "  secretcode  " }

      assert_redirected_to root_path
      get root_path
      assert_response :success
      assert_select "p", text: PRELAUNCH_COPY, count: 0
    end
  end

  test "create with invalid code shows error" do
    with_gate(code: "secretcode") do
      post invite_path, params: { code: "wrongcode" }

      assert_redirected_to root_path
      assert_equal "Invalid code.", flash[:alert]
      assert_nil cookies[Gated::COOKIE]
    end
  end

  test "create with blank code shows error" do
    with_gate(code: "secretcode") do
      post invite_path, params: { code: "" }

      assert_redirected_to root_path
      assert_equal "Invalid code.", flash[:alert]
    end
  end

  test "create with no gate configured rejects all codes" do
    without_gate do
      post invite_path, params: { code: "anycode" }

      assert_redirected_to root_path
      assert_equal "Invalid code.", flash[:alert]
    end
  end

  # No integration test for the rate_limit branch: Rails 8 captures the
  # cache store at class-load time (`store: cache_store` is the default
  # arg of `rate_limit`), so swapping Rails.cache from a test doesn't
  # reach the macro's closure. The other rate-limited controllers in
  # this codebase (sessions, passwords, magic_links, registrations,
  # applications) don't test the limit branch either — the macro is
  # declarative and well-covered by Rails itself.
end
