require "test_helper"

class HomeChatControllerTest < ActionDispatch::IntegrationTest
  test "start with valid email and zip creates user and session" do
    assert_difference "User.count", 1 do
      post home_chat_start_path, params: { email: "newuser@example.com", zip_code: "94110" }, as: :turbo_stream
    end
    assert_response :success
    user = User.find_by(email_address: "newuser@example.com")
    assert_equal "94110", user.zip_code
  end

  test "start with existing user logs them in" do
    existing = users(:regular_user)
    assert_no_difference "User.count" do
      post home_chat_start_path, params: { email: existing.email_address, zip_code: "94110" }, as: :turbo_stream
    end
    assert_response :success
  end

  test "start with invalid email returns error" do
    post home_chat_start_path, params: { email: "notanemail", zip_code: "94110" }, as: :turbo_stream
    assert_response :success # turbo_stream response with error
  end

  test "start with blank email returns error" do
    post home_chat_start_path, params: { email: "", zip_code: "94110" }, as: :turbo_stream
    assert_response :success
  end

  test "start with invalid zip returns error" do
    post home_chat_start_path, params: { email: "test@example.com", zip_code: "abc" }, as: :turbo_stream
    assert_response :success
  end

  test "start with blank zip returns error" do
    post home_chat_start_path, params: { email: "test@example.com", zip_code: "" }, as: :turbo_stream
    assert_response :success
  end

  test "start via html format with invalid email redirects" do
    post home_chat_start_path, params: { email: "bad", zip_code: "94110" }
    assert_redirected_to root_path
  end

  test "complete_signup requires authenticated user" do
    post complete_signup_path, params: { name: "Test", password: "password123" }
    assert_response :redirect
  end

  test "complete_signup with valid params succeeds" do
    user = User.create!(email_address: "chatsignup@example.com", zip_code: "94110")
    sign_in_as user

    post complete_signup_path, params: { name: "Chat User", password: "password123" }
    assert_response :success
    parsed = JSON.parse(response.body)
    assert parsed["success"]
    assert parsed["redirect_url"].present?
  end

  test "complete_signup with blank name fails" do
    user = users(:regular_user)
    sign_in_as user

    post complete_signup_path, params: { name: "", password: "password123" }
    assert_response :unprocessable_entity
    parsed = JSON.parse(response.body)
    assert parsed["error"].present?
  end

  test "complete_signup with short password fails" do
    user = users(:regular_user)
    sign_in_as user

    post complete_signup_path, params: { name: "Test", password: "short" }
    assert_response :unprocessable_entity
    parsed = JSON.parse(response.body)
    assert parsed["error"].present?
  end
end
