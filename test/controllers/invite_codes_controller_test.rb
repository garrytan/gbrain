require "test_helper"

class InviteCodesControllerTest < ActionDispatch::IntegrationTest
  test "create with valid code sets cookie and redirects" do
    with_gate(code: "secretcode") do
      post invite_path, params: { code: "secretcode" }

      assert_redirected_to root_path
      assert_equal "true", cookies[Gated::COOKIE]
    end
  end

  test "create with valid code is case insensitive" do
    with_gate(code: "SecretCode") do
      post invite_path, params: { code: "SECRETCODE" }

      assert_redirected_to root_path
      assert_equal "true", cookies[Gated::COOKIE]
    end
  end

  test "create with valid code strips whitespace" do
    with_gate(code: "secretcode") do
      post invite_path, params: { code: "  secretcode  " }

      assert_redirected_to root_path
      assert_equal "true", cookies[Gated::COOKIE]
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
end
