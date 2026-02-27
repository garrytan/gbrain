require "test_helper"

class InviteCodesControllerTest < ActionDispatch::IntegrationTest
  test "create with valid invite code sets cookie and redirects" do
    with_invite_code("secretcode") do
      post invite_path, params: { code: "secretcode" }

      assert_redirected_to root_path
      assert_equal "Welcome to Garry's List!", flash[:notice]
      assert_equal "true", cookies[CookieNames.invited]
    end
  end

  test "create with valid invite code is case insensitive" do
    with_invite_code("SecretCode") do
      post invite_path, params: { code: "SECRETCODE" }

      assert_redirected_to root_path
      assert_equal "true", cookies[CookieNames.invited]
    end
  end

  test "create with valid invite code strips whitespace" do
    with_invite_code("secretcode") do
      post invite_path, params: { code: "  secretcode  " }

      assert_redirected_to root_path
      assert_equal "true", cookies[CookieNames.invited]
    end
  end

  test "create with invalid invite code shows error" do
    with_invite_code("secretcode") do
      post invite_path, params: { code: "wrongcode" }

      assert_redirected_to root_path
      assert_equal "Invalid invite code.", flash[:alert]
      assert_nil cookies[CookieNames.invited]
    end
  end

  test "create with blank invite code shows error" do
    with_invite_code("secretcode") do
      post invite_path, params: { code: "" }

      assert_redirected_to root_path
      assert_equal "Invalid invite code.", flash[:alert]
    end
  end

  test "create with no INVITE_CODE env var rejects all codes" do
    with_invite_code(nil) do
      post invite_path, params: { code: "anycode" }

      assert_redirected_to root_path
      assert_equal "Invalid invite code.", flash[:alert]
    end
  end

  private

  def with_invite_code(code)
    original = ENV["INVITE_CODE"]
    ENV["INVITE_CODE"] = code
    yield
  ensure
    ENV["INVITE_CODE"] = original
  end
end
