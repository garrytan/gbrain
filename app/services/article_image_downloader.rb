class ArticleImageDownloader
  include GracefulShutdown

  def kill_file_name; "images"; end

  # Downloads og:image from articles and stores as ContentMedia

  def initialize(verbose: true, log_file: nil)
    @verbose = verbose
    @log_file = log_file
    @stats = { downloaded: 0, skipped: 0, failed: 0, no_image: 0 }
  end

  def download_all
    cleanup_kill_file
    articles = ContentSource.where(source_type: :news)
      .where.not(id: ContentMedia.select(:content_source_id))

    total = articles.count
    log "[ArticleImages] Found #{total} articles without images"
    log "[ArticleImages] #{kill_file_instructions}"

    start_time = Time.current
    articles.find_each.with_index do |article, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:downloaded], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      download_image(article)

      if (index + 1) % 50 == 0 || index == total - 1
        elapsed = Time.current - start_time
        rate = (index + 1) / elapsed
        remaining = (total - index - 1) / rate rescue 0
        log "[ArticleImages] [#{index + 1}/#{total}] (#{((index + 1) * 100.0 / total).round(1)}%) ETA: #{format_duration(remaining)}"
      end

      sleep(0.5)  # Be nice to image servers
    end

    log "[ArticleImages] Complete! Downloaded: #{@stats[:downloaded]}, Skipped: #{@stats[:skipped]}, No image: #{@stats[:no_image]}, Failed: #{@stats[:failed]}"
    @stats
  end

  def download_image(article)
    image_url = extract_image_url(article)

    unless image_url
      @stats[:no_image] += 1
      return
    end

    # Skip if already has media
    if article.content_media.any?
      @stats[:skipped] += 1
      return
    end

    # Download the image
    response = fetch_image(image_url)
    unless response
      @stats[:failed] += 1
      return
    end

    # Create ContentMedia
    content_media = ContentMedia.create!(
      content_source: article,
      media_type: :photo,
      position: 0,
      original_url: image_url,
      metadata: {
        "photo_credit" => extract_photo_credit(article),
        "og_image" => true
      }
    )

    # Generate S3 key and upload
    s3_key = content_media.generate_s3_key
    content_type = response[:content_type] || guess_content_type(image_url)

    content_media.file.attach(
      io: StringIO.new(response[:body]),
      filename: File.basename(URI.parse(image_url).path) || "image.jpg",
      content_type: content_type,
      key: s3_key
    )

    content_media.update!(s3_key: s3_key)
    @stats[:downloaded] += 1

    log "[ArticleImages] Downloaded: #{image_url.truncate(60)}"
  rescue => e
    log "[ArticleImages] Error for #{article.source_url}: #{e.message}"
    @stats[:failed] += 1
  end

  private

  def extract_image_url(article)
    meta = article.metadata || {}

    # Try various metadata keys for og:image
    url = meta["ogImage"] || meta["og:image"] || meta["image"] ||
          meta["twitter:image"] || meta.dig("sailthru.image.full")

    return nil unless url.present?

    # Handle array values (some sites return multiple images)
    url = url.first if url.is_a?(Array)
    return nil unless url.is_a?(String)

    # Handle relative URLs
    if url.start_with?("/")
      base_uri = URI.parse(article.source_url)
      url = "#{base_uri.scheme}://#{base_uri.host}#{url}"
    end

    url
  end

  def extract_photo_credit(article)
    meta = article.metadata || {}

    # Common metadata fields for photo credits
    meta["photo_credit"] || meta["image_credit"] || meta["credits"] ||
      meta["og:image:alt"] || meta["twitter:image:alt"]
  end

  def fetch_image(url)
    uri = URI.parse(url)

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = (uri.scheme == "https")
    http.open_timeout = 10
    http.read_timeout = 30

    request = Net::HTTP::Get.new(uri.request_uri)
    request["User-Agent"] = "GarrysListBot/1.0"

    response = http.request(request)

    if response.is_a?(Net::HTTPSuccess)
      {
        body: response.body,
        content_type: response.content_type
      }
    elsif response.is_a?(Net::HTTPRedirection)
      # Follow redirect (one level)
      fetch_image(response["location"])
    else
      log "[ArticleImages] HTTP #{response.code} for #{url}"
      nil
    end
  rescue => e
    log "[ArticleImages] Fetch error: #{e.message}"
    nil
  end

  def guess_content_type(url)
    ext = File.extname(URI.parse(url).path).downcase
    case ext
    when ".jpg", ".jpeg" then "image/jpeg"
    when ".png" then "image/png"
    when ".gif" then "image/gif"
    when ".webp" then "image/webp"
    else "image/jpeg"
    end
  rescue
    "image/jpeg"
  end

  def format_duration(seconds)
    return "0s" if seconds <= 0
    minutes = (seconds / 60).to_i
    secs = (seconds % 60).to_i
    minutes > 0 ? "#{minutes}m #{secs}s" : "#{secs}s"
  end

  def log(message)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M:%S")
    formatted = "[#{timestamp}] #{message}"
    puts formatted if @verbose
    @log_file&.puts(formatted)
    @log_file&.flush
  end
end
