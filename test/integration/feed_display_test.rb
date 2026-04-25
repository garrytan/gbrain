require "test_helper"

class FeedDisplayTest < ActionDispatch::IntegrationTest
  include SessionTestHelper

  setup do
    # Disable prelaunch mode for these tests since they test anonymous access
    Rails.application.config.prelaunch_mode = false
  end

  teardown do
    Rails.application.config.prelaunch_mode = false
  end

  test "anonymous user sees homepage with posts" do
    get root_path

    assert_response :success
    # Homepage shows published posts in article elements
    assert_select "article"
  end

  test "logged-in user sees feed page" do
    user = users(:verified_user)
    sign_in_as(user)

    get feed_path

    assert_response :success
  end

  test "navigation shows Top Stories link for authenticated users" do
    user = users(:verified_user)
    sign_in_as(user)

    get root_path

    assert_response :success
    assert_select "nav a", text: "Top Stories"
  end

  test "navigation shows Political AI link when feature flag enabled" do
    user = users(:verified_user)
    sign_in_as(user)
    feature_flags(:show_political_ai).update!(enabled: true)

    get root_path

    assert_response :success
    assert_select "nav a", text: "Your Political AI"
  end

  test "navigation hides Political AI link when feature flag disabled" do
    user = users(:verified_user)
    sign_in_as(user)
    feature_flags(:show_political_ai).update!(enabled: false)

    get root_path

    assert_response :success
    assert_select "nav a", text: "Your Political AI", count: 0
  end

  test "footer shows About Us link" do
    get root_path

    assert_response :success
    assert_select "footer a", text: "About Us"
  end

  test "navigation shows Issues link for all users with invite" do
    # Anonymous user with invite sees Issues
    get root_path
    assert_response :success
    assert_select "nav a", text: "Issues"
  end

  test "navigation does not show Issues without invite" do
    Rails.application.config.prelaunch_mode = true
    get root_path
    assert_response :success
    assert_select "nav a", text: "Issues", count: 0
  ensure
    Rails.application.config.prelaunch_mode = false
  end

  test "blog post cards display correctly on homepage" do
    user = users(:admin_user)
    post = Post.create!(
      title: "Blog Test Post",
      author: user,
      status: "published",
      visibility: "public",
      published_at: 1.day.ago
    )
    post.content = "Test content"
    post.save!

    get root_path

    assert_response :success
    assert_includes response.body, "Blog Test Post"
  end

  test "homepage shows fallback posts" do
    # Create a published post for fallback
    user = users(:admin_user)
    post = Post.create!(
      title: "Fallback Post",
      author: user,
      status: "published",
      visibility: "public",
      published_at: 1.day.ago
    )
    post.content = "Fallback content"
    post.save!

    get root_path

    assert_response :success
    assert_includes response.body, "Fallback Post"
  end
end
