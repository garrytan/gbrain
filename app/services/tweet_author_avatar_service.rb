require "open-uri"

# Downloads tweet author avatars from Twitter and re-hosts on S3/CloudFront.
#
# Data flow:
#   X API profile_image_url → strip _normal, use _bigger (73x73)
#     → download from pbs.twimg.com
#     → upload to S3 (key: author_avatars/{username}.{ext})
#     → store CDN URL in ContentSource.metadata["author_avatar_cdn_url"]
#
# Deduplicates by username — checks if any ContentSource already has a CDN URL
# for this author before downloading.
#
# Graceful failure: logs warning and returns nil (renderer falls back to
# initial-letter avatar).
class TweetAuthorAvatarService
  DOWNLOAD_TIMEOUT = 10 # seconds
  # NOTE: No retry/backoff on HTTP failures. Acceptable for current callers
  # (rake backfill, ThreadIngestionService, ContentBundleReingestService) which
  # are all background jobs with graceful nil fallback. Add exponential backoff
  # if this service is ever called from a synchronous request path.
  S3_PREFIX = "author_avatars"

  class << self
    # Download avatar and store CDN URL in content_source metadata.
    # Returns CDN URL string or nil on failure.
    def download_and_store(username:, url:, content_source:)
      return nil if username.blank? || url.blank?

      # Dedup: check if we already have a CDN URL for this author
      existing_cdn_url = find_existing_cdn_url(username)
      if existing_cdn_url
        store_cdn_url(content_source, existing_cdn_url)
        return existing_cdn_url
      end

      # Use _bigger suffix (73x73, crisp on retina at 40x40 display)
      download_url = url.gsub("_normal", "_bigger")

      # Download and upload to S3
      cdn_url = fetch_and_upload_avatar(username, download_url)
      return nil unless cdn_url

      store_cdn_url(content_source, cdn_url)
      cdn_url
    rescue => e
      Rails.logger.warn("[TweetAuthorAvatarService] Failed for @#{username}: #{e.class} - #{e.message}")
      nil
    end

    # Download image from URL and upload to S3. Returns CDN URL or nil.
    # Extracted as instance-style call so Mocha can stub it in tests.
    def fetch_and_upload_avatar(username, download_url)
      io = URI.open(download_url, open_timeout: DOWNLOAD_TIMEOUT, read_timeout: DOWNLOAD_TIMEOUT) # rubocop:disable Security/Open
      content_type = io.content_type || "image/jpeg"
      body = io.read
      extension = content_type.split("/").last.sub("jpeg", "jpg")

      s3_key = "#{S3_PREFIX}/#{username}.#{extension}"
      blob = ActiveStorage::Blob.create_and_upload!(
        io: StringIO.new(body),
        filename: "#{username}.#{extension}",
        content_type: content_type,
        key: s3_key
      )

      CdnUrlService.url(blob.key)
    end

    private

    def find_existing_cdn_url(username)
      ContentSource.where(source_type: "tweet")
                   .where("metadata->>'author_username' = ? AND metadata->>'author_avatar_cdn_url' IS NOT NULL", username)
                   .limit(1)
                   .pick(Arel.sql("metadata->>'author_avatar_cdn_url'"))
    end

    def store_cdn_url(content_source, cdn_url)
      content_source.update!(metadata: content_source.metadata.merge("author_avatar_cdn_url" => cdn_url))
    end
  end
end
