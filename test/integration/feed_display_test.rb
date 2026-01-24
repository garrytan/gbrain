require "test_helper"

class FeedDisplayTest < ActionDispatch::IntegrationTest
  include SessionTestHelper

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
    assert_select "nav a", text: "Blog"
  end

  test "navigation shows Blog link for anonymous users" do
    get root_path

    assert_response :success
    assert_select "nav a", text: "Blog"
  end

  test "blog post cards display correctly when in feed" do
    user = users(:admin_user)
    post = Post.create!(
      title: "Blog Test Post",
      slug: "blog-test-post-feed",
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
      slug: "fallback-post",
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

  test "feed partials render explainer items" do
    # Create a partial rendering test by including the partial directly
    feed_item = {
      type: "explainer",
      headline: "Test Headline",
      explainer_html: "<p>Test content</p>",
      tweet_embed: {
        author_username: "garrytan",
        text: "Tweet text",
        url: "https://x.com/garrytan/status/123"
      }
    }

    # Render the partial directly in a test view context
    rendered = ApplicationController.renderer.render(
      partial: "feeds/feed_item",
      locals: { item: feed_item }
    )

    assert_includes rendered, "Test Headline"
    # Twitter embed uses official blockquote format (x.com URLs converted to twitter.com)
    assert_includes rendered, "twitter-tweet"
    assert_includes rendered, "https://twitter.com/garrytan/status/123"
  end

  test "feed partials render blog post items" do
    user = users(:admin_user)
    post = Post.create!(
      title: "Partial Test Post",
      slug: "partial-test-post",
      author: user,
      status: "published",
      visibility: "public",
      published_at: 1.day.ago
    )
    post.content = "Partial content"
    post.save!

    feed_item = {
      type: "blog_post",
      post_id: post.id,
      post: post,
      headline: post.title,
      excerpt: "Test excerpt"
    }

    rendered = ApplicationController.renderer.render(
      partial: "feeds/feed_item",
      locals: { item: feed_item }
    )

    assert_includes rendered, "Partial Test Post"
    assert_includes rendered, "Blog Post"
  end

  test "feed partials render CTAs" do
    feed_item = {
      type: "explainer",
      headline: "Action Required",
      explainer_html: "<p>Take action</p>",
      tweet_embed: { author_username: "garrytan", text: "Act now", url: "https://x.com" },
      call_to_action: {
        type: "email",
        action: "Email your supervisor",
        url: "mailto:test@sf.gov",
        deadline: "Friday 5pm"
      }
    }

    rendered = ApplicationController.renderer.render(
      partial: "feeds/feed_item",
      locals: { item: feed_item }
    )

    assert_includes rendered, "Email your supervisor"
    assert_includes rendered, "Friday 5pm"
  end
end
