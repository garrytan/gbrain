require "test_helper"

class InstagramUrlDetectorTest < ActiveSupport::TestCase
  # Standard post URLs
  test "detects instagram.com/p/ URLs" do
    url = "https://instagram.com/p/CxR7pNbO3Kw"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "CxR7pNbO3Kw", InstagramUrlDetector.extract_post_id(url)
  end

  test "detects www.instagram.com/p/ URLs" do
    url = "https://www.instagram.com/p/CxR7pNbO3Kw"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "CxR7pNbO3Kw", InstagramUrlDetector.extract_post_id(url)
  end

  test "detects m.instagram.com/p/ URLs" do
    url = "https://m.instagram.com/p/CxR7pNbO3Kw"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "CxR7pNbO3Kw", InstagramUrlDetector.extract_post_id(url)
  end

  # Reel URLs
  test "detects instagram.com/reel/ URLs" do
    url = "https://www.instagram.com/reel/DAk3pQ1O7Lm"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "DAk3pQ1O7Lm", InstagramUrlDetector.extract_post_id(url)
  end

  # IGTV URLs
  test "detects instagram.com/tv/ URLs" do
    url = "https://www.instagram.com/tv/CxR7pNbO3Kw"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "CxR7pNbO3Kw", InstagramUrlDetector.extract_post_id(url)
  end

  # Post type detection
  test "post_type returns :post for /p/ URLs" do
    assert_equal :post, InstagramUrlDetector.post_type("https://www.instagram.com/p/CxR7pNbO3Kw")
  end

  test "post_type returns :reel for /reel/ URLs" do
    assert_equal :reel, InstagramUrlDetector.post_type("https://www.instagram.com/reel/DAk3pQ1O7Lm")
  end

  test "post_type returns :tv for /tv/ URLs" do
    assert_equal :tv, InstagramUrlDetector.post_type("https://www.instagram.com/tv/CxR7pNbO3Kw")
  end

  # Edge cases
  test "handles URLs with trailing slash" do
    url = "https://www.instagram.com/p/CxR7pNbO3Kw/"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "CxR7pNbO3Kw", InstagramUrlDetector.extract_post_id(url)
  end

  test "handles URLs with query params" do
    url = "https://www.instagram.com/p/CxR7pNbO3Kw/?utm_source=ig_web_copy_link"
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "CxR7pNbO3Kw", InstagramUrlDetector.extract_post_id(url)
  end

  test "handles URLs with tracking params on reels" do
    url = "https://www.instagram.com/reel/DAk3pQ1O7Lm/?igsh=MXN1bHAxNGR0cGY2Zw=="
    assert InstagramUrlDetector.instagram_url?(url)
    assert_equal "DAk3pQ1O7Lm", InstagramUrlDetector.extract_post_id(url)
  end

  # Negative cases — MUST NOT match these
  test "does not match profile URLs" do
    refute InstagramUrlDetector.instagram_url?("https://www.instagram.com/garrytan")
    assert_nil InstagramUrlDetector.extract_post_id("https://www.instagram.com/garrytan")
  end

  test "does not match profile URLs with trailing slash" do
    refute InstagramUrlDetector.instagram_url?("https://www.instagram.com/garrytan/")
  end

  test "does not match explore page" do
    refute InstagramUrlDetector.instagram_url?("https://www.instagram.com/explore/")
  end

  test "does not match stories" do
    refute InstagramUrlDetector.instagram_url?("https://www.instagram.com/stories/garrytan/")
  end

  test "returns nil for non-Instagram URLs" do
    refute InstagramUrlDetector.instagram_url?("https://example.com/photo")
    assert_nil InstagramUrlDetector.extract_post_id("https://example.com/photo")
  end

  test "returns nil for blank URLs" do
    refute InstagramUrlDetector.instagram_url?(nil)
    refute InstagramUrlDetector.instagram_url?("")
    assert_nil InstagramUrlDetector.extract_post_id(nil)
    assert_nil InstagramUrlDetector.extract_post_id("")
  end

  # Normalization
  test "normalize_url returns canonical format for posts" do
    urls = [
      "https://instagram.com/p/CxR7pNbO3Kw",
      "https://www.instagram.com/p/CxR7pNbO3Kw/",
      "https://m.instagram.com/p/CxR7pNbO3Kw/?utm_source=ig_web"
    ]

    urls.each do |url|
      assert_equal "https://www.instagram.com/p/CxR7pNbO3Kw/", InstagramUrlDetector.normalize_url(url)
    end
  end

  test "normalize_url returns canonical format for reels" do
    url = "https://instagram.com/reel/DAk3pQ1O7Lm/?igsh=abc123"
    assert_equal "https://www.instagram.com/reel/DAk3pQ1O7Lm/", InstagramUrlDetector.normalize_url(url)
  end

  test "normalize_url returns canonical format for tv" do
    url = "https://m.instagram.com/tv/CxR7pNbO3Kw"
    assert_equal "https://www.instagram.com/tv/CxR7pNbO3Kw/", InstagramUrlDetector.normalize_url(url)
  end

  test "normalize_url returns nil for non-Instagram URLs" do
    assert_nil InstagramUrlDetector.normalize_url("https://example.com")
  end
end
