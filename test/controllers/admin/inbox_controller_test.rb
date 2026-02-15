require "test_helper"

class Admin::InboxControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_inbox_index_path
    assert_response :success
    assert_select "h1", "Inbox"
  end

  test "index returns JSON with reply data" do
    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    assert_kind_of Array, data
  end

  test "rewrites renders successfully" do
    get rewrites_admin_inbox_index_path
    assert_response :success
    assert_select "h1", "Rewrites"
  end

  test "show renders user thread" do
    user = users(:verified_user)
    get admin_inbox_path(user)
    assert_response :success
  end

  test "requires admin" do
    sign_out
    get admin_inbox_index_path
    assert_response :redirect
  end
end
