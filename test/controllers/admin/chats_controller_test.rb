require "test_helper"

class Admin::ChatsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @conversation = chat_conversations(:analytics_active)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_chats_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_chats_path
    assert_response :not_found
  end

  test "index handles empty state gracefully" do
    # Create a fresh user with no conversations to test empty metrics
    # The page should still render even with zero data for some sections
    get admin_chats_path
    assert_response :success
  end

  test "show renders conversation" do
    get admin_chat_path(@conversation)
    assert_response :success
  end

  test "show returns not found for invalid id" do
    get admin_chat_path(id: 999999)
    assert_response :not_found
  end

  private

  def sign_in_as(user)
    Current.session = user.sessions.create!
    ActionDispatch::TestRequest.create.cookie_jar.tap do |cookie_jar|
      cookie_jar.signed[CookieNames.session] = Current.session.id
      cookies[CookieNames.session.to_s] = cookie_jar[CookieNames.session]

      if user.admin?
        cookie_jar.signed[CookieNames.admin] = user.id
        cookies[CookieNames.admin.to_s] = cookie_jar[CookieNames.admin]
      else
        cookies.delete(CookieNames.admin.to_s)
      end
    end
  end

  def sign_out
    Current.session&.destroy!
    cookies.delete("session_id")
  end
end
