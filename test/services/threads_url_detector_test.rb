require "test_helper"

class ThreadsUrlDetectorTest < ActiveSupport::TestCase
  # Standard post URLs
  test "detects threads.net/@user/post/ URLs" do
    url = "https://threads.net/@garrytan/post/CxR7pNbO3Kw"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  test "detects www.threads.net/@user/post/ URLs" do
    url = "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  # threads.com domain (alternate domain, redirects to threads.net)
  test "detects threads.com/@user/post/ URLs" do
    url = "https://www.threads.com/@zuck/post/D9rwsE5dSz"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "D9rwsE5dSz", ThreadsUrlDetector.extract_post_id(url)
  end

  test "detects threads.com/@user/post/ URLs with query params" do
    url = "https://www.threads.com/@zuck/post/D9rwsE5dSz?xmt=AQF0Nfygtfza"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "D9rwsE5dSz", ThreadsUrlDetector.extract_post_id(url)
  end

  test "detects threads.com/t/ short URLs" do
    url = "https://threads.com/t/D9rwsE5dSz"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "D9rwsE5dSz", ThreadsUrlDetector.extract_post_id(url)
  end

  test "normalize_url works with threads.com input" do
    url = "https://www.threads.com/@zuck/post/D9rwsE5dSz?xmt=AQF0Nfygtfza"
    assert_equal "https://www.threads.net/t/D9rwsE5dSz", ThreadsUrlDetector.normalize_url(url)
  end

  # Short post URLs
  test "detects threads.net/t/ short URLs" do
    url = "https://threads.net/t/CxR7pNbO3Kw"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  test "detects www.threads.net/t/ short URLs" do
    url = "https://www.threads.net/t/CxR7pNbO3Kw"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  # Edge cases
  test "handles URLs with trailing slash" do
    url = "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw/"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  test "handles URLs with query params" do
    url = "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw?igshid=abc123"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  test "handles usernames with dots and underscores" do
    url = "https://www.threads.net/@user.name_123/post/CxR7pNbO3Kw"
    assert ThreadsUrlDetector.threads_url?(url)
    assert_equal "CxR7pNbO3Kw", ThreadsUrlDetector.extract_post_id(url)
  end

  # Negative cases
  test "does not match profile URLs" do
    refute ThreadsUrlDetector.threads_url?("https://www.threads.net/@garrytan")
    assert_nil ThreadsUrlDetector.extract_post_id("https://www.threads.net/@garrytan")
  end

  test "does not match profile URLs with trailing slash" do
    refute ThreadsUrlDetector.threads_url?("https://www.threads.net/@garrytan/")
  end

  test "does not match search page" do
    refute ThreadsUrlDetector.threads_url?("https://www.threads.net/search")
  end

  test "returns nil for non-Threads URLs" do
    refute ThreadsUrlDetector.threads_url?("https://example.com/post")
    assert_nil ThreadsUrlDetector.extract_post_id("https://example.com/post")
  end

  test "returns nil for blank URLs" do
    refute ThreadsUrlDetector.threads_url?(nil)
    refute ThreadsUrlDetector.threads_url?("")
    assert_nil ThreadsUrlDetector.extract_post_id(nil)
    assert_nil ThreadsUrlDetector.extract_post_id("")
  end

  # Normalization
  test "normalize_url returns canonical format from user post URL" do
    urls = [
      "https://threads.net/@garrytan/post/CxR7pNbO3Kw",
      "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw/",
      "https://www.threads.net/@garrytan/post/CxR7pNbO3Kw?igshid=abc123"
    ]

    urls.each do |url|
      assert_equal "https://www.threads.net/t/CxR7pNbO3Kw", ThreadsUrlDetector.normalize_url(url)
    end
  end

  test "normalize_url returns canonical format from short URL" do
    url = "https://threads.net/t/CxR7pNbO3Kw"
    assert_equal "https://www.threads.net/t/CxR7pNbO3Kw", ThreadsUrlDetector.normalize_url(url)
  end

  test "normalize_url returns nil for non-Threads URLs" do
    assert_nil ThreadsUrlDetector.normalize_url("https://example.com")
  end
end
