# frozen_string_literal: true

require "test_helper"

class OgTagsTest < ActionDispatch::IntegrationTest
  # No setup needed: Outlets::Hosted#gate is nil in test env by default,
  # so anonymous requests aren't gated. If the test-env default ever
  # changes, wrap individual tests with `without_gate { ... }`.

  # ============================================
  # Post show page OG tags
  # ============================================

  test "post show page has required OG tags" do
    post = posts(:published_post)
    get post_path(post)

    assert_response :success
    assert_select 'meta[property="og:title"]' do |elements|
      assert_equal post.title, elements.first["content"]
    end
    assert_select 'meta[property="og:type"][content="article"]'
    assert_select 'meta[property="og:url"]'
    assert_select 'meta[property="og:site_name"][content="Garry\'s List"]'
  end

  test "post show page has OG image dimensions" do
    post = posts(:published_post)
    get post_path(post)

    assert_response :success
    assert_select 'meta[property="og:image:width"]' do |elements|
      assert_equal Post::OG_IMAGE_WIDTH.to_s, elements.first["content"]
    end
    assert_select 'meta[property="og:image:height"]' do |elements|
      assert_equal Post::OG_IMAGE_HEIGHT.to_s, elements.first["content"]
    end
  end

  # Note: og:image:type is intentionally omitted since actual images are JPEG, not PNG

  test "post show page has Twitter card tags" do
    post = posts(:published_post)
    get post_path(post)

    assert_response :success
    assert_select 'meta[name="twitter:card"][content="summary_large_image"]'
    assert_select 'meta[name="twitter:site"][content="@garryslist"]'
    assert_select 'meta[name="twitter:title"]' do |elements|
      assert_equal post.title, elements.first["content"]
    end
  end

  test "post with subtitle uses subtitle for OG description" do
    post = posts(:published_post)
    post.update!(subtitle: "This is the subtitle")
    get post_path(post)

    assert_response :success
    assert_select 'meta[property="og:description"]' do |elements|
      assert_equal "This is the subtitle", elements.first["content"]
    end
    assert_select 'meta[name="twitter:description"]' do |elements|
      assert_equal "This is the subtitle", elements.first["content"]
    end
  end

  test "post without subtitle uses tldr for OG description" do
    post = posts(:published_post)
    post.update!(subtitle: nil, structured_content: { "tldr" => "This is the TLDR summary" })
    get post_path(post)

    assert_response :success
    assert_select 'meta[property="og:description"]' do |elements|
      assert_equal "This is the TLDR summary", elements.first["content"]
    end
  end

  test "post has article metadata" do
    post = posts(:published_post)
    get post_path(post)

    assert_response :success
    assert_select 'meta[property="article:author"]'
    assert_select 'meta[property="article:published_time"]'
  end

  test "post page does not have duplicate OG tags from layout defaults" do
    post = posts(:published_post)
    get post_path(post)

    assert_response :success
    # Should only have ONE og:title tag (from post, not layout default)
    assert_select 'meta[property="og:title"]', count: 1
    # Should be article type, not website
    assert_select 'meta[property="og:type"][content="article"]', count: 1
    assert_select 'meta[property="og:type"][content="website"]', count: 0
  end

  # ============================================
  # Default OG tags on other pages
  # ============================================

  test "homepage has default OG tags when no custom head content" do
    get root_path

    assert_response :success
    assert_select 'meta[property="og:site_name"][content="Garry\'s List"]'
    assert_select 'meta[property="og:type"][content="website"]'
    assert_select 'meta[name="twitter:card"][content="summary_large_image"]'
  end

  test "posts index has default OG tags" do
    get posts_path

    assert_response :success
    assert_select 'meta[property="og:site_name"][content="Garry\'s List"]'
  end

  test "default pages have OG image type" do
    get posts_path

    assert_response :success
    assert_select 'meta[property="og:image:type"][content="image/png"]'
  end

  # ============================================
  # Social crawler access (must not be blocked)
  # ============================================

  test "Twitterbot user agent gets 200 and OG tags on post page" do
    post = posts(:published_post)
    get post_path(post), headers: { "User-Agent" => "Mozilla/5.0 (compatible; Twitterbot/1.0)" }

    assert_response :success
    assert_select 'meta[property="og:title"]'
  end

  test "facebookexternalhit user agent gets 200 and OG tags on post page" do
    post = posts(:published_post)
    get post_path(post), headers: { "User-Agent" => "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)" }

    assert_response :success
    assert_select 'meta[property="og:title"]'
  end

  test "LinkedInBot user agent gets 200 and OG tags on post page" do
    post = posts(:published_post)
    get post_path(post), headers: { "User-Agent" => "LinkedInBot/1.0 (compatible; Mozilla/5.0)" }

    assert_response :success
    assert_select 'meta[property="og:title"]'
  end

  # ============================================
  # OG image constants
  # ============================================

  test "OG image dimensions are standard size" do
    assert_equal 1200, Post::OG_IMAGE_WIDTH
    assert_equal 630, Post::OG_IMAGE_HEIGHT
  end
end
