# Unified CDN URL generation for all S3-hosted assets.
# Replaces Post.cloudfront_url / PdfHostedFile#cdn_url with a single source of truth.
class CdnUrlService
  def self.host
    @host ||= Rails.application.credentials.dig(:aws, :cloudfront_host)
  end

  def self.enabled?
    host.present?
  end

  def self.url(key)
    return nil unless enabled? && key.present?
    "https://#{host}/#{key}"
  end

  # Reset cached host (for testing)
  def self.reset!
    @host = nil
  end
end
