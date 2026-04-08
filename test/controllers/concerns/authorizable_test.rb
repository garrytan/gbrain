# frozen_string_literal: true

require "test_helper"

class AuthorizableTest < ActionDispatch::IntegrationTest
  setup do
    @gl = newsrooms(:garrys_list)
  end

  test "super admin bypasses permit checks" do
    sign_in_as users(:admin_user)
    switch_to_newsroom @gl

    get admin_posts_path
    assert_response :success
  end

  test "member with permitted role gets access" do
    editor = create_member(@gl, role: :editor)
    sign_in_as editor
    switch_to_newsroom @gl

    get admin_posts_path
    assert_response :success
  end

  test "non-member is denied" do
    # verified_user has no newsroom memberships; regular_user now has a
    # GL editor fixture (editor_gl), which would pass authz checks.
    sign_in_as users(:verified_user)
    switch_to_newsroom @gl

    get admin_posts_path
    assert_response :redirect
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  test "non-super-admin denied on controller with no permit declarations" do
    editor = create_member(@gl, role: :editor)
    sign_in_as editor
    switch_to_newsroom @gl

    # FeatureFlagsController has no permit declarations — default-deny
    get admin_feature_flags_path
    assert_response :redirect
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  test "super admin can access controller with no permit declarations" do
    sign_in_as users(:admin_user)
    switch_to_newsroom @gl

    get admin_feature_flags_path
    assert_response :success
  end

  test "member without required role is denied" do
    author = create_member(@gl, role: :author)
    sign_in_as author
    switch_to_newsroom @gl

    # Authors can't update (editor+ only)
    patch admin_post_path(Post.create!(
      title: "Test", status: "draft", visibility: "public",
      author: author, newsroom: @gl
    )), params: { post: { title: "Updated" } }
    assert_response :redirect
    assert_equal "You are not authorized to access this page.", flash[:alert]
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
