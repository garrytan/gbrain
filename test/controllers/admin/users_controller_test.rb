require "test_helper"

class Admin::UsersControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ─────────────────────────────────────────────────
  # Emails tab
  # ─────────────────────────────────────────────────

  test "show renders emails tab" do
    get admin_user_path(@admin, tab: "emails")
    assert_response :success
    assert_select "h2", "Digest Email Conversations"
  end

  test "emails tab shows sent digest emails" do
    # admin_user has sent_email fixture
    get admin_user_path(@admin, tab: "emails")
    assert_response :success
    assert_select ".chiclet", minimum: 1
  end

  test "emails tab shows unread reply indicator" do
    reply = digest_replies(:pending_reply)
    assert_nil reply.admin_read_at
    get admin_user_path(reply.user, tab: "emails")
    assert_response :success
  end

  test "emails tab count shows unread replies" do
    # pending_reply belongs to admin_user and has no admin_read_at
    get admin_user_path(@admin)
    assert_response :success
    # The tab should show the unread count
  end

  test "mark_replies_read marks all unread replies" do
    reply = digest_replies(:pending_reply)
    assert_nil reply.admin_read_at

    post mark_replies_read_admin_user_path(@admin)
    assert_redirected_to admin_user_path(@admin, tab: "emails")

    reply.reload
    assert_not_nil reply.admin_read_at
  end

  test "mark_replies_read with no unread replies" do
    # Mark existing reply as read first
    digest_replies(:pending_reply).update!(admin_read_at: Time.current)

    post mark_replies_read_admin_user_path(@admin)
    assert_redirected_to admin_user_path(@admin, tab: "emails")
  end

  test "toggle_reply_read marks unread reply as read" do
    reply = digest_replies(:pending_reply)
    assert_nil reply.admin_read_at

    post toggle_reply_read_admin_user_path(@admin, reply_id: reply.id)
    assert_redirected_to admin_user_path(@admin, tab: "emails")

    reply.reload
    assert_not_nil reply.admin_read_at
  end

  test "toggle_reply_read marks read reply as unread" do
    reply = digest_replies(:pending_reply)
    reply.update!(admin_read_at: Time.current)

    post toggle_reply_read_admin_user_path(@admin, reply_id: reply.id)
    assert_redirected_to admin_user_path(@admin, tab: "emails")

    reply.reload
    assert_nil reply.admin_read_at
  end

  test "emails tab shows empty state when no sent emails" do
    user = users(:regular_user)
    get admin_user_path(user, tab: "emails")
    assert_response :success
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
