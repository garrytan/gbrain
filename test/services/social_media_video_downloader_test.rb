# frozen_string_literal: true

require "test_helper"

class SocialMediaVideoDownloaderTest < ActiveSupport::TestCase
  # ─── supported_url? ────────────────────────────────────────

  test "supported_url? returns true for TikTok" do
    assert SocialMediaVideoDownloader.supported_url?("https://www.tiktok.com/@user/video/7234567890123456789")
  end

  test "supported_url? returns true for Instagram reel" do
    assert SocialMediaVideoDownloader.supported_url?("https://www.instagram.com/reel/CxYzAbCdEf/")
  end

  test "supported_url? returns true for Threads" do
    assert SocialMediaVideoDownloader.supported_url?("https://www.threads.net/@user/post/CxYzAbCdEf")
  end

  test "supported_url? returns false for YouTube" do
    refute SocialMediaVideoDownloader.supported_url?("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
  end

  test "supported_url? returns false for generic URLs" do
    refute SocialMediaVideoDownloader.supported_url?("https://example.com/video.mp4")
  end

  # ─── URL validation ────────────────────────────────────────

  test "rejects URLs from non-allowed domains" do
    downloader = SocialMediaVideoDownloader.new("https://evil.com/video", verbose: false)

    assert_raises(SocialMediaVideoDownloader::UnsupportedUrlError) do
      downloader.download!
    end
  end

  test "rejects invalid URLs" do
    downloader = SocialMediaVideoDownloader.new("not a url at all", verbose: false)

    assert_raises(SocialMediaVideoDownloader::UnsupportedUrlError) do
      downloader.download!
    end
  end

  # ─── download! with stubbed yt-dlp ─────────────────────────

  test "download! returns path and content_type on success" do
    url = "https://www.tiktok.com/@user/video/7234567890123456789"
    downloader = SocialMediaVideoDownloader.new(url, verbose: false)

    # Stub binary check
    Open3.stubs(:capture3).with("which", "yt-dlp").returns(["yt-dlp\n", "", stub(success?: true)])

    # Stub actual download
    Dir.stubs(:mktmpdir).with("yt-dlp").returns("/tmp/yt-dlp-test").yields("/tmp/yt-dlp-test") if false
    tmpdir = Dir.mktmpdir("yt-dlp-test")
    Dir.stubs(:mktmpdir).with("yt-dlp").returns(tmpdir)

    # Create a fake downloaded file
    video_path = File.join(tmpdir, "video.mp4")
    File.write(video_path, "fake video content" * 100)

    Open3.stubs(:capture3).with(
      "yt-dlp",
      "--format", "worst[ext=mp4]/worst",
      "--no-playlist",
      "--no-overwrites",
      "--output", File.join(tmpdir, "video.%(ext)s"),
      "--quiet",
      "--socket-timeout", "30",
      "--retries", "1",
      url
    ).returns(["", "", stub(success?: true)])

    result = downloader.download!

    assert_equal video_path, result[:path]
    assert_equal "video/mp4", result[:content_type]
    assert_equal tmpdir, result[:tmpdir]
  ensure
    FileUtils.rm_rf(tmpdir) if tmpdir
  end

  test "download! raises on yt-dlp failure" do
    url = "https://www.tiktok.com/@user/video/7234567890123456789"
    downloader = SocialMediaVideoDownloader.new(url, verbose: false)

    Open3.stubs(:capture3).with("which", "yt-dlp").returns(["yt-dlp\n", "", stub(success?: true)])

    tmpdir = Dir.mktmpdir("yt-dlp-test")
    Dir.stubs(:mktmpdir).with("yt-dlp").returns(tmpdir)

    Open3.stubs(:capture3).with(
      "yt-dlp",
      "--format", "worst[ext=mp4]/worst",
      "--no-playlist",
      "--no-overwrites",
      "--output", File.join(tmpdir, "video.%(ext)s"),
      "--quiet",
      "--socket-timeout", "30",
      "--retries", "1",
      url
    ).returns(["", "ERROR: Video unavailable", stub(success?: false, exitstatus: 1)])

    assert_raises(SocialMediaVideoDownloader::DownloadError) do
      downloader.download!
    end
  ensure
    FileUtils.rm_rf(tmpdir) if tmpdir
  end

  test "download! raises when yt-dlp is not installed" do
    url = "https://www.tiktok.com/@user/video/7234567890123456789"
    downloader = SocialMediaVideoDownloader.new(url, verbose: false)

    Open3.stubs(:capture3).with("which", "yt-dlp").returns(["", "", stub(success?: false)])

    assert_raises(SocialMediaVideoDownloader::BinaryMissingError) do
      downloader.download!
    end
  end

  test "download! raises on empty output file" do
    url = "https://www.tiktok.com/@user/video/7234567890123456789"
    downloader = SocialMediaVideoDownloader.new(url, verbose: false)

    Open3.stubs(:capture3).with("which", "yt-dlp").returns(["yt-dlp\n", "", stub(success?: true)])

    tmpdir = Dir.mktmpdir("yt-dlp-test")
    Dir.stubs(:mktmpdir).with("yt-dlp").returns(tmpdir)

    # yt-dlp "succeeds" but produces no file
    Open3.stubs(:capture3).with(
      "yt-dlp",
      "--format", "worst[ext=mp4]/worst",
      "--no-playlist",
      "--no-overwrites",
      "--output", File.join(tmpdir, "video.%(ext)s"),
      "--quiet",
      "--socket-timeout", "30",
      "--retries", "1",
      url
    ).returns(["", "", stub(success?: true)])

    assert_raises(SocialMediaVideoDownloader::DownloadError) do
      downloader.download!
    end
  ensure
    FileUtils.rm_rf(tmpdir) if tmpdir
  end

  # ─── Error hierarchy ───────────────────────────────────────

  test "all errors inherit from DownloadError" do
    assert SocialMediaVideoDownloader::UnsupportedUrlError < SocialMediaVideoDownloader::DownloadError
    assert SocialMediaVideoDownloader::BinaryMissingError < SocialMediaVideoDownloader::DownloadError
    assert SocialMediaVideoDownloader::TimeoutError < SocialMediaVideoDownloader::DownloadError
  end

  # ─── Constants ─────────────────────────────────────────────

  test "ALLOWED_DOMAINS includes expected platforms" do
    domains = SocialMediaVideoDownloader::ALLOWED_DOMAINS
    assert_includes domains, "tiktok.com"
    assert_includes domains, "instagram.com"
    assert_includes domains, "threads.net"
    assert_includes domains, "vm.tiktok.com"
  end
end
