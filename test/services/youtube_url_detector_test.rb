require "test_helper"

class YoutubeUrlDetectorTest < ActiveSupport::TestCase
  # Standard watch URLs
  test "detects youtube.com/watch?v= URLs" do
    url = "https://youtube.com/watch?v=dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "detects www.youtube.com/watch?v= URLs" do
    url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "detects m.youtube.com/watch?v= URLs" do
    url = "https://m.youtube.com/watch?v=dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  # Alternative URL formats
  test "detects youtube.com/v/ URLs" do
    url = "https://youtube.com/v/dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "detects youtube.com/embed/ URLs" do
    url = "https://www.youtube.com/embed/dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "detects youtube.com/shorts/ URLs" do
    url = "https://www.youtube.com/shorts/dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "detects youtu.be/ short URLs" do
    url = "https://youtu.be/dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "detects youtube-nocookie.com/embed/ URLs" do
    url = "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  # Edge cases
  test "handles URLs with extra query params" do
    url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "handles URLs with timestamps" do
    url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=123"
    assert YoutubeUrlDetector.youtube_url?(url)
    assert_equal "dQw4w9WgXcQ", YoutubeUrlDetector.extract_video_id(url)
  end

  test "returns nil for non-YouTube URLs" do
    refute YoutubeUrlDetector.youtube_url?("https://example.com/video")
    assert_nil YoutubeUrlDetector.extract_video_id("https://example.com/video")
  end

  test "returns nil for malformed YouTube URLs" do
    refute YoutubeUrlDetector.youtube_url?("https://youtube.com/watch")
    assert_nil YoutubeUrlDetector.extract_video_id("https://youtube.com/watch")
  end

  # Normalization
  test "normalize_url returns canonical format" do
    urls = [
      "https://youtu.be/dQw4w9WgXcQ",
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
      "https://youtube-nocookie.com/embed/dQw4w9WgXcQ"
    ]

    urls.each do |url|
      assert_equal "https://www.youtube.com/watch?v=dQw4w9WgXcQ", YoutubeUrlDetector.normalize_url(url)
    end
  end

  # Thumbnail URLs
  test "thumbnail_url generates correct URL" do
    assert_equal "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
                 YoutubeUrlDetector.thumbnail_url("dQw4w9WgXcQ")
  end

  test "thumbnail_url with quality option" do
    assert_equal "https://img.youtube.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
                 YoutubeUrlDetector.thumbnail_url("dQw4w9WgXcQ", quality: :maxresdefault)
  end
end
