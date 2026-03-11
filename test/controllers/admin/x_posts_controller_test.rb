require "test_helper"

class Admin::XPostsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_x_posts_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_x_posts_path
    assert_redirected_to root_path
  end

  test "index filters by step" do
    get admin_x_posts_path, params: { step: "pending" }
    assert_response :success
  end

  test "index filters by worthy status" do
    get admin_x_posts_path, params: { worthy: "true" }
    assert_response :success
  end

  test "index filters by has_post" do
    get admin_x_posts_path, params: { has_post: "true" }
    assert_response :success
  end

  test "index filters by tweet_type original" do
    get admin_x_posts_path, params: { tweet_type: "original" }
    assert_response :success
  end
end
