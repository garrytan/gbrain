# frozen_string_literal: true

require "test_helper"

class UrlRoutingConcernTest < ActiveSupport::TestCase
  # Simple test harness that includes the concern
  class TestRouter
    include UrlRoutingConcern
  end

  setup do
    @router = TestRouter.new
  end

  # ─── detect_url_type ────────────────────────────────────────

  test "detects YouTube URL" do
    assert_equal :youtube, @router.detect_url_type("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    assert_equal :youtube, @router.detect_url_type("https://youtu.be/dQw4w9WgXcQ")
  end

  test "detects tweet URL on x.com" do
    assert_equal :tweet, @router.detect_url_type("https://x.com/garrytan/status/1234567890")
  end

  test "detects tweet URL on twitter.com" do
    assert_equal :tweet, @router.detect_url_type("https://twitter.com/garrytan/status/1234567890")
  end

  test "detects Instagram URL as social_media" do
    assert_equal :social_media, @router.detect_url_type("https://www.instagram.com/reel/CxYzAbCdEf/")
  end

  test "detects TikTok URL as social_media" do
    assert_equal :social_media, @router.detect_url_type("https://www.tiktok.com/@user/video/7234567890123456789")
  end

  test "detects Threads URL as social_media" do
    assert_equal :social_media, @router.detect_url_type("https://www.threads.net/@user/post/CxYzAbCdEf")
  end

  test "detects PDF URL" do
    assert_equal :pdf, @router.detect_url_type("https://example.com/report.pdf")
  end

  test "detects direct media URL for images" do
    assert_equal :media, @router.detect_url_type("https://example.com/photo.jpg")
    assert_equal :media, @router.detect_url_type("https://example.com/photo.png")
    assert_equal :media, @router.detect_url_type("https://example.com/photo.webp")
  end

  test "detects direct media URL for videos" do
    assert_equal :media, @router.detect_url_type("https://example.com/clip.mp4")
    assert_equal :media, @router.detect_url_type("https://example.com/clip.mov")
    assert_equal :media, @router.detect_url_type("https://example.com/clip.webm")
  end

  test "detects media URL with query parameters" do
    assert_equal :media, @router.detect_url_type("https://example.com/clip.mp4?token=abc")
  end

  test "falls back to article for generic URLs" do
    assert_equal :article, @router.detect_url_type("https://example.com/some-article")
    assert_equal :article, @router.detect_url_type("https://nytimes.com/2024/01/01/politics/story.html")
  end

  # ─── social_media_url? ─────────────────────────────────────

  test "social_media_url? returns true for supported platforms" do
    assert @router.social_media_url?("https://www.instagram.com/reel/CxYzAbCdEf/")
    assert @router.social_media_url?("https://www.tiktok.com/@user/video/7234567890123456789")
    assert @router.social_media_url?("https://www.threads.net/@user/post/CxYzAbCdEf")
  end

  test "social_media_url? returns false for non-social URLs" do
    refute @router.social_media_url?("https://example.com/article")
    refute @router.social_media_url?("https://x.com/garrytan/status/123")
    refute @router.social_media_url?("https://youtube.com/watch?v=abc")
  end

  # ─── detect_media_type (private, tested via send) ──────────

  test "detect_media_type returns :video for video extensions" do
    assert_equal :video, @router.send(:detect_media_type, "https://example.com/clip.mp4")
    assert_equal :video, @router.send(:detect_media_type, "https://example.com/clip.mov")
    assert_equal :video, @router.send(:detect_media_type, "https://example.com/clip.webm")
  end

  test "detect_media_type returns :photo for image extensions" do
    assert_equal :photo, @router.send(:detect_media_type, "https://example.com/photo.jpg")
    assert_equal :photo, @router.send(:detect_media_type, "https://example.com/photo.png")
    assert_equal :photo, @router.send(:detect_media_type, "https://example.com/photo.gif")
  end

  # ─── URL type priority ─────────────────────────────────────

  test "YouTube takes priority over generic article" do
    assert_equal :youtube, @router.detect_url_type("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
  end

  test "tweet takes priority over article" do
    assert_equal :tweet, @router.detect_url_type("https://x.com/user/status/1234567890")
  end
end
