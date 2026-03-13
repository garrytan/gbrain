# frozen_string_literal: true

# Downloads videos from TikTok, Instagram, and Threads using yt-dlp.
#
# Safety:
#   1. Domain whitelist — only ALLOWED_DOMAINS are accepted
#   2. Open3 with array args — no shell interpolation
#   3. Temp dir with ensure cleanup — no orphaned files
#   4. Timeout — 120s max per download
#
# Usage:
#   result = SocialMediaVideoDownloader.new("https://www.tiktok.com/@user/video/123", verbose: true).download!
#   # => { path: "/tmp/yt-dlp.../video.mp4", content_type: "video/mp4" }
#   # Caller is responsible for cleanup of path after use.
#
class SocialMediaVideoDownloader
  include VerboseLogging

  ALLOWED_DOMAINS = %w[tiktok.com instagram.com threads.net threads.com vm.tiktok.com].freeze
  DOWNLOAD_TIMEOUT = 120 # seconds
  MAX_FILE_SIZE = 500.megabytes

  class DownloadError < StandardError; end
  class UnsupportedUrlError < DownloadError; end
  class BinaryMissingError < DownloadError; end
  class TimeoutError < DownloadError; end

  attr_reader :url, :verbose

  def initialize(url, verbose: false)
    @url = url
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def self.supported_url?(url)
    InstagramUrlDetector.instagram_url?(url) ||
      TiktokUrlDetector.tiktok_url?(url) ||
      ThreadsUrlDetector.threads_url?(url)
  end

  # Downloads the video and returns { path:, content_type: }.
  # The file at `path` is the caller's responsibility to clean up.
  # Raises DownloadError on failure.
  def download!
    validate_url!
    validate_binary!

    log "[SocialMediaVideoDownloader].download! - #{@url.truncate(80)}"

    tmpdir = Dir.mktmpdir("yt-dlp")
    output_template = File.join(tmpdir, "video.%(ext)s")

    begin
      Timeout.timeout(DOWNLOAD_TIMEOUT, TimeoutError, "yt-dlp download timed out after #{DOWNLOAD_TIMEOUT}s") do
        stdout, stderr, status = Open3.capture3(
          "yt-dlp",
          "--format", "worst[ext=mp4]/worst",  # smallest mp4 to save bandwidth + storage
          "--no-playlist",
          "--no-overwrites",
          "--output", output_template,
          "--quiet",
          "--socket-timeout", "30",  # child self-terminates on network idle (prevents orphan on Ruby Timeout)
          "--retries", "1",          # minimal retries — we have our own timeout
          @url
        )

        unless status.success?
          raise DownloadError, "yt-dlp failed (exit #{status.exitstatus}): #{stderr.truncate(200)}"
        end
      end

      # Find the downloaded file
      downloaded = Dir.glob(File.join(tmpdir, "video.*")).first
      unless downloaded && File.exist?(downloaded) && File.size(downloaded) > 0
        raise DownloadError, "yt-dlp produced no output file"
      end

      if File.size(downloaded) > MAX_FILE_SIZE
        raise DownloadError, "Downloaded file exceeds #{MAX_FILE_SIZE / 1.megabyte}MB limit"
      end

      content_type = detect_content_type(downloaded)
      log "[SocialMediaVideoDownloader].download! - success: #{(File.size(downloaded) / 1.megabyte.to_f).round(1)}MB, #{content_type}"

      { path: downloaded, content_type: content_type, tmpdir: tmpdir }
    rescue => e
      # Clean up on failure
      FileUtils.rm_rf(tmpdir) if Dir.exist?(tmpdir)
      raise
    end
  end

  private

  def validate_url!
    uri = URI.parse(@url)
    host = uri.host&.downcase
    unless host && ALLOWED_DOMAINS.any? { |domain| host == domain || host.end_with?(".#{domain}") }
      raise UnsupportedUrlError, "URL domain not in allowlist: #{host}"
    end
  rescue URI::InvalidURIError => e
    raise UnsupportedUrlError, "Invalid URL: #{e.message}"
  end

  def validate_binary!
    _, _, status = Open3.capture3("which", "yt-dlp")
    unless status.success?
      raise BinaryMissingError, "yt-dlp is not installed. Install with: pip install yt-dlp"
    end
  end

  def detect_content_type(path)
    ext = File.extname(path).downcase
    case ext
    when ".mp4" then "video/mp4"
    when ".webm" then "video/webm"
    when ".mkv" then "video/x-matroska"
    when ".mov" then "video/quicktime"
    else "video/mp4"
    end
  end
end
