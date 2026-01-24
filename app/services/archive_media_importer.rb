class ArchiveMediaImporter
  include GracefulShutdown

  def kill_file_name; "media_import"; end

  ARCHIVE_PATH = "/Users/garrytan/Downloads/twitter-2026-01-23-b582f54c46fd74bba044e7ff4e171b4df7cabf1f2d5cee17beaf25bf4465b817"
  MEDIA_DIR = File.join(ARCHIVE_PATH, "data", "tweets_media")

  def initialize(verbose: true, log_file: nil)
    @verbose = verbose
    @log_file = log_file
    @stats = { imported: 0, skipped: 0, failed: 0 }
  end

  def import_all
    cleanup_kill_file
    log "[MediaImporter] Starting media import from archive..."
    log "[MediaImporter] #{kill_file_instructions}"

    # Parse tweets.js to get media mappings
    tweets_with_media = parse_archive_media

    log "[MediaImporter] Found #{tweets_with_media.size} tweets with media"

    # Get imported tweet IDs
    imported_tweet_ids = ContentSource.where(source_type: :tweet)
      .where("metadata->>'source' LIKE ?", "twitter_archive%")
      .pluck(Arel.sql("metadata->>'tweet_id'"))
      .to_set

    log "[MediaImporter] #{imported_tweet_ids.size} tweets imported, checking for media..."

    # Filter to only imported tweets
    relevant_media = tweets_with_media.select { |t| imported_tweet_ids.include?(t[:tweet_id]) }
    total = relevant_media.size

    log "[MediaImporter] #{total} imported tweets have media to process"

    start_time = Time.current
    relevant_media.each_with_index do |tweet_media, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:imported], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      import_tweet_media(tweet_media)

      if (index + 1) % 50 == 0 || index == total - 1
        elapsed = Time.current - start_time
        rate = (index + 1) / elapsed
        remaining = (total - index - 1) / rate
        log "[MediaImporter] [#{index + 1}/#{total}] (#{((index + 1) * 100.0 / total).round(1)}%) ETA: #{format_duration(remaining)}"
      end
    end

    log "[MediaImporter] Complete! Imported: #{@stats[:imported]}, Skipped: #{@stats[:skipped]}, Failed: #{@stats[:failed]}"
    @stats
  end

  private

  def parse_archive_media
    tweets_path = File.join(ARCHIVE_PATH, "data", "tweets.js")
    content = File.read(tweets_path)
    json_content = content.sub(/^window\.YTD\.tweets\.part0\s*=\s*/, "")
    tweets = JSON.parse(json_content).map { |t| t["tweet"] }

    tweets_with_media = []

    tweets.each do |tweet|
      media = tweet.dig("extended_entities", "media")
      next unless media

      media_items = media.map.with_index do |m, idx|
        {
          media_type: m["type"],
          media_id: m["id_str"],
          media_url: m["media_url"],
          position: idx,
          video_info: m["video_info"]
        }
      end

      tweets_with_media << {
        tweet_id: tweet["id_str"],
        media: media_items
      }
    end

    tweets_with_media
  end

  def import_tweet_media(tweet_media)
    tweet_id = tweet_media[:tweet_id]

    # Find the ContentSource
    source = ContentSource.find_by("metadata->>'tweet_id' = ?", tweet_id)
    unless source
      @stats[:skipped] += 1
      return
    end

    tweet_media[:media].each do |media_item|
      import_single_media(source, media_item, tweet_id)
    end
  end

  def import_single_media(source, media_item, tweet_id)
    # Skip if already exists
    if ContentMedia.exists?(content_source: source, source_id: media_item[:media_id])
      @stats[:skipped] += 1
      return
    end

    # Find the file in the archive
    file_path = find_media_file(tweet_id, media_item[:media_url])
    unless file_path
      log "[MediaImporter] File not found for tweet #{tweet_id}, media #{media_item[:media_id]}"
      @stats[:failed] += 1
      return
    end

    # Create ContentMedia record
    content_media = ContentMedia.create!(
      content_source: source,
      media_type: media_item[:media_type],
      position: media_item[:position],
      original_url: media_item[:media_url],
      source_id: media_item[:media_id],
      metadata: build_metadata(media_item)
    )

    # Upload to S3
    upload_to_s3(content_media, file_path)

    @stats[:imported] += 1
  rescue => e
    log "[MediaImporter] Error importing media for tweet #{tweet_id}: #{e.message}"
    @stats[:failed] += 1
  end

  def find_media_file(tweet_id, media_url)
    # Extract filename from media_url (e.g., "G-rXygLaMAAh1U-.jpg")
    url_filename = media_url.split("/").last

    # Try exact match first: {tweet_id}-{url_filename}
    exact_path = File.join(MEDIA_DIR, "#{tweet_id}-#{url_filename}")
    return exact_path if File.exist?(exact_path)

    # Try glob for any file starting with tweet_id
    pattern = File.join(MEDIA_DIR, "#{tweet_id}-*")
    matches = Dir.glob(pattern)
    return matches.first if matches.any?

    nil
  end

  def upload_to_s3(content_media, file_path)
    # Generate stable S3 key using source_id (Twitter media_id)
    s3_key = content_media.generate_s3_key

    # Check if blob already exists (from previous failed run)
    existing_blob = ActiveStorage::Blob.find_by(key: s3_key)
    if existing_blob
      # Reuse existing blob
      content_media.file.attach(existing_blob)
    else
      content_media.file.attach(
        io: File.open(file_path),
        filename: File.basename(file_path),
        content_type: mime_type_for(file_path),
        key: s3_key
      )
    end

    # Store the key for seed export/import
    content_media.update!(s3_key: s3_key)
  end

  def mime_type_for(file_path)
    ext = File.extname(file_path).downcase
    case ext
    when ".jpg", ".jpeg" then "image/jpeg"
    when ".png" then "image/png"
    when ".gif" then "image/gif"
    when ".mp4" then "video/mp4"
    when ".webp" then "image/webp"
    else "application/octet-stream"
    end
  end

  def build_metadata(media_item)
    meta = {}

    if media_item[:video_info]
      meta["duration_millis"] = media_item[:video_info]["duration_millis"]
      meta["aspect_ratio"] = media_item[:video_info]["aspect_ratio"]
      meta["variants"] = media_item[:video_info]["variants"]&.map do |v|
        { "bitrate" => v["bitrate"], "content_type" => v["content_type"], "url" => v["url"] }
      end
    end

    meta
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
