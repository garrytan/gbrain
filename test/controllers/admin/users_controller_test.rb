require "test_helper"

class Admin::UsersControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Search
  # ─────────────────────────────────────────────────

  test "search returns matching users by name" do
    get search_admin_users_path(format: :json), params: { q: "Admin" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].is_a?(Array)
    assert data["results"].any? { |r| r["name"] == "Admin User" }
  end

  test "search returns matching users by email" do
    get search_admin_users_path(format: :json), params: { q: "admin@example" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].any? { |r| r["email"] == "admin@example.com" }
  end

  test "search is case insensitive" do
    get search_admin_users_path(format: :json), params: { q: "admin" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].any? { |r| r["name"] == "Admin User" }
  end

  test "search returns empty for short queries" do
    get search_admin_users_path(format: :json), params: { q: "a" }
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal [], data["results"]
  end

  test "search returns empty for blank query" do
    get search_admin_users_path(format: :json), params: { q: "" }
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal [], data["results"]
  end

  test "search limits to 8 results" do
    get search_admin_users_path(format: :json), params: { q: "example" }
    assert_response :success
    data = JSON.parse(response.body)
    assert data["results"].length <= 8
  end

  test "search includes membership status" do
    get search_admin_users_path(format: :json), params: { q: "Admin" }
    assert_response :success
    data = JSON.parse(response.body)
    result = data["results"].find { |r| r["name"] == "Admin User" }
    assert result.key?("membership_status")
  end

  test "search includes url to user detail" do
    get search_admin_users_path(format: :json), params: { q: "Admin" }
    assert_response :success
    data = JSON.parse(response.body)
    result = data["results"].find { |r| r["name"] == "Admin User" }
    assert_match %r{/admin/users/\d+}, result["url"]
  end

  test "search requires admin" do
    delete session_path
    get search_admin_users_path(format: :json), params: { q: "admin" }
    assert_response :redirect
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[:session_id] = Current.session.id
      cookies["session_id"] = cookie_jar[:session_id]
    end
  end
end
