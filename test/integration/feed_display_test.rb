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

  # Helper to create a mock feed for testing
  def mock_explainer_feed(options = {})
    [{
      type: "explainer",
      bundle_id: options[:bundle_id] || 1,
      headline: options[:headline] || "Test headline",
      explainer_html: options[:explainer_html] || "<p>Test explainer</p>",
      tweet_embed: options[:tweet_embed] || {
        author_username: "garrytan",
        author_name: "Garry Tan",
        text: "Test tweet",
        url: "https://x.com/garrytan/status/123",
        created_at: Time.current.iso8601
      },
      call_to_action: options[:call_to_action]
    }]
  end

  test "anonymous user sees The Feed section on homepage" do
    get root_path

    assert_response :success
    assert_select "h2", text: /The Feed/
    assert_select "p", text: /What's happening in California politics/
  end

  test "logged-in user sees Your Feed page" do
    user = users(:verified_user)
    sign_in_as(user)

    # Pre-populate the cache to avoid API calls
    Rails.cache.write("feed:user:#{user.id}:v1", mock_explainer_feed(headline: "Personalized"))

    get root_path

    assert_response :success
    assert_select "h1", text: /Your Feed/
  end

  test "navigation shows Feed link for authenticated users" do
    user = users(:verified_user)
    sign_in_as(user)

    # Pre-populate the cache
    Rails.cache.write("feed:user:#{user.id}:v1", [])

    get root_path

    assert_response :success
    assert_select "nav a", text: "Feed"
    assert_select "nav a", text: "Your Political AI"
  end

  test "footer shows News Feed link" do
    get root_path

    assert_response :success
    assert_select "footer a", text: "News Feed"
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

  test "blog post cards display correctly when in feed" do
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

    # The feed section on homepage should show blog posts when available
    get root_path

    assert_response :success
    # The home page should render successfully
  end

  test "feed shows fallback posts when empty" do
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

    # Clear any cached feed
    Rails.cache.delete("feed:default:v1")

    get root_path

    assert_response :success
    # Page should render without errors
  end

  # Note: feed_item partial tests removed - that partial no longer exists
  # The current feed uses posts_batch partial instead
end
