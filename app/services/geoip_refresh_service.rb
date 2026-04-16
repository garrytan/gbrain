# Manages GeoIP database lifecycle: download from cache (S3/CloudFront),
# download from MaxMind, and upload to S3.
#
# Boot-time flow (geoip:download rake task):
#
#   download!
#     │
#     ├─ try download_from_cache! (CloudFront — fast, no rate limit)
#     │    │
#     │    ├─ success → write .mmdb, done
#     │    └─ failure → fall through
#     │
#     └─ fallback download_from_maxmind! (direct — has daily rate limit)
#          │
#          ├─ success → write .mmdb, done
#          └─ failure → raise (entrypoint treats as non-fatal)
#
# Weekly refresh flow (GeoipRefreshJob):
#
#   download_from_maxmind! → upload_to_s3!
#
class GeoipRefreshService
  MMDB_PATH = Rails.root.join("db/data/GeoLite2-City.mmdb")
  S3_KEY = "geoip/GeoLite2-City.mmdb"
  MAXMIND_URL_TEMPLATE = "https://download.maxmind.com/app/geoip_download?edition_id=GeoLite2-City&license_key=%s&suffix=tar.gz"
  MAX_REDIRECTS = 5

  # Download .mmdb with S3 cache first, MaxMind fallback.
  # Returns :cache or :maxmind indicating which source succeeded.
  def download!
    begin
      download_from_cache!
      :cache
    rescue => e
      Rails.logger.info "[GeoipRefresh] Cache download failed (#{e.message}), falling back to MaxMind"
      download_from_maxmind!
      :maxmind
    end
  end

  # Download .mmdb from S3 via CloudFront. Streams to avoid 70MB in memory.
  def download_from_cache!
    cdn_url = CdnUrlService.url(S3_KEY)
    raise "CloudFront not configured" unless cdn_url

    ensure_dest_dir!
    download_streaming(cdn_url, MMDB_PATH)

    GeoipService.reset!
    true
  end

  # Download .mmdb from MaxMind (tar.gz), extract .mmdb.
  def download_from_maxmind!
    license_key = Rails.application.credentials.dig(:maxmind, :license_key)
    raise "MaxMind license key not found in credentials" unless license_key

    ensure_dest_dir!
    dest = MMDB_PATH.dirname
    tar_path = dest.join("GeoLite2-City.tar.gz")

    url = MAXMIND_URL_TEMPLATE % license_key
    download_streaming(url, tar_path)

    system("tar", "-xzf", tar_path.to_s, "-C", dest.to_s, "--strip-components=1", "--include=*.mmdb")
    File.delete(tar_path) if File.exist?(tar_path)

    raise ".mmdb file not found after extraction" unless File.exist?(MMDB_PATH)

    GeoipService.reset!
    true
  end

  # Upload local .mmdb to S3.
  def upload_to_s3!
    raise "No local .mmdb file at #{MMDB_PATH}" unless File.exist?(MMDB_PATH)

    File.open(MMDB_PATH, "rb") do |file|
      s3_client.put_object(
        bucket: bucket,
        key: S3_KEY,
        body: file,
        content_type: "application/octet-stream"
      )
    end

    CdnUrlService.url(S3_KEY)
  end

  private

  def ensure_dest_dir!
    FileUtils.mkdir_p(MMDB_PATH.dirname)
  end

  # Streaming HTTP download with redirect following.
  # Writes response body in chunks to avoid loading entire file into memory.
  def download_streaming(url, dest_path, redirects_remaining: MAX_REDIRECTS)
    uri = URI(url)

    redirects_remaining.times do
      Net::HTTP.start(
        uri.host, uri.port,
        use_ssl: uri.scheme == "https",
        open_timeout: 10,
        read_timeout: 30,
        write_timeout: 30
      ) do |http|
        request = Net::HTTP::Get.new(uri)
        http.request(request) do |response|
          case response
          when Net::HTTPSuccess
            File.open(dest_path, "wb") do |file|
              response.read_body { |chunk| file.write(chunk) }
            end
            return true
          when Net::HTTPRedirection
            uri = URI(response["location"])
          else
            raise "HTTP #{response.code} downloading #{uri.host}#{uri.path}"
          end
        end
      end
    end

    raise "Too many redirects downloading from #{URI(url).host}"
  end

  def s3_client
    @s3_client ||= Aws::S3::Client.new(
      region: Rails.application.credentials.dig(:aws, :region) || "us-west-2",
      access_key_id: Rails.application.credentials.dig(:aws, :access_key_id),
      secret_access_key: Rails.application.credentials.dig(:aws, :secret_access_key)
    )
  end

  def bucket
    Rails.application.credentials.dig(:aws, :bucket)
  end
end
