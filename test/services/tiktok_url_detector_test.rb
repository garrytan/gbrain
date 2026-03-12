require "test_helper"

class TiktokUrlDetectorTest < ActiveSupport::TestCase
  # Standard video URLs
  test "detects tiktok.com/@user/video/ URLs" do
    url = "https://tiktok.com/@garrytan/video/7312345678901234567"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "7312345678901234567", TiktokUrlDetector.extract_video_id(url)
  end

  test "detects www.tiktok.com/@user/video/ URLs" do
    url = "https://www.tiktok.com/@garrytan/video/7312345678901234567"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "7312345678901234567", TiktokUrlDetector.extract_video_id(url)
  end

  test "detects m.tiktok.com/@user/video/ URLs" do
    url = "https://m.tiktok.com/@garrytan/video/7312345678901234567"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "7312345678901234567", TiktokUrlDetector.extract_video_id(url)
  end

  # Short URLs
  test "detects vm.tiktok.com/ short URLs" do
    url = "https://vm.tiktok.com/ZMrY8Kn3X"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "ZMrY8Kn3X", TiktokUrlDetector.extract_video_id(url)
  end

  test "detects vm.tiktok.com/ short URLs with trailing slash" do
    url = "https://vm.tiktok.com/ZMrY8Kn3X/"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "ZMrY8Kn3X", TiktokUrlDetector.extract_video_id(url)
  end

  # Edge cases
  test "handles URLs with query params" do
    url = "https://www.tiktok.com/@garrytan/video/7312345678901234567?is_from_webapp=1&sender_device=pc"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "7312345678901234567", TiktokUrlDetector.extract_video_id(url)
  end

  test "handles usernames with dots and underscores" do
    url = "https://www.tiktok.com/@user.name_123/video/7312345678901234567"
    assert TiktokUrlDetector.tiktok_url?(url)
    assert_equal "7312345678901234567", TiktokUrlDetector.extract_video_id(url)
  end

  # Short URL detection
  test "short_url? returns true for vm.tiktok.com URLs" do
    assert TiktokUrlDetector.short_url?("https://vm.tiktok.com/ZMrY8Kn3X")
  end

  test "short_url? returns false for standard URLs" do
    refute TiktokUrlDetector.short_url?("https://www.tiktok.com/@garrytan/video/7312345678901234567")
  end

  # Negative cases
  test "does not match profile URLs" do
    refute TiktokUrlDetector.tiktok_url?("https://www.tiktok.com/@garrytan")
    assert_nil TiktokUrlDetector.extract_video_id("https://www.tiktok.com/@garrytan")
  end

  test "does not match trending page" do
    refute TiktokUrlDetector.tiktok_url?("https://www.tiktok.com/trending")
  end

  test "returns nil for non-TikTok URLs" do
    refute TiktokUrlDetector.tiktok_url?("https://example.com/video")
    assert_nil TiktokUrlDetector.extract_video_id("https://example.com/video")
  end

  test "returns nil for blank URLs" do
    refute TiktokUrlDetector.tiktok_url?(nil)
    refute TiktokUrlDetector.tiktok_url?("")
    assert_nil TiktokUrlDetector.extract_video_id(nil)
    assert_nil TiktokUrlDetector.extract_video_id("")
  end

  # Normalization
  test "normalize_url returns canonical format" do
    urls = [
      "https://tiktok.com/@garrytan/video/7312345678901234567",
      "https://www.tiktok.com/@garrytan/video/7312345678901234567?is_from_webapp=1",
      "https://m.tiktok.com/@garrytan/video/7312345678901234567"
    ]

    urls.each do |url|
      assert_equal "https://tiktok.com/@garrytan/video/7312345678901234567",
                   TiktokUrlDetector.normalize_url(url)
    end
  end

  test "normalize_url returns nil for short URLs (needs HTTP resolution)" do
    assert_nil TiktokUrlDetector.normalize_url("https://vm.tiktok.com/ZMrY8Kn3X")
  end

  test "normalize_url returns nil for non-TikTok URLs" do
    assert_nil TiktokUrlDetector.normalize_url("https://example.com")
  end

  # Short URL resolution
  test "resolve_short_url resolves redirect to canonical URL" do
    # Stub HTTP to return a redirect to a standard TikTok URL
    redirect_response = stub(
      is_a?: false
    )
    redirect_response.stubs(:is_a?).with(Net::HTTPRedirection).returns(true)
    redirect_response.stubs(:[]).with("location").returns(
      "https://www.tiktok.com/@garrytan/video/7312345678901234567?is_from_webapp=1"
    )

    Net::HTTP.stubs(:start).returns(redirect_response)

    result = TiktokUrlDetector.resolve_short_url("https://vm.tiktok.com/ZMrY8Kn3X")
    assert_equal "https://tiktok.com/@garrytan/video/7312345678901234567", result
  end

  test "resolve_short_url returns nil on network error" do
    Net::HTTP.stubs(:start).raises(Errno::ECONNREFUSED, "Connection refused")

    result = TiktokUrlDetector.resolve_short_url("https://vm.tiktok.com/ZMrY8Kn3X")
    assert_nil result
  end

  test "resolve_short_url returns nil for non-redirect response" do
    ok_response = stub(is_a?: false)
    ok_response.stubs(:is_a?).with(Net::HTTPRedirection).returns(false)
    Net::HTTP.stubs(:start).returns(ok_response)

    result = TiktokUrlDetector.resolve_short_url("https://vm.tiktok.com/ZMrY8Kn3X")
    assert_nil result
  end

  test "resolve_short_url returns nil for non-short URLs" do
    result = TiktokUrlDetector.resolve_short_url("https://tiktok.com/@garrytan/video/7312345678901234567")
    assert_nil result
  end
end
