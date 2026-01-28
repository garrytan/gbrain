namespace :media do
  desc "Pre-process image variants (large, medium, thumb) and store in S3"
  task :process_variants, [:size] => :environment do |_, args|
    size = (args[:size] || "large").to_sym
    unless size.in?([:large, :medium, :thumb, :ocr])
      puts "Invalid size. Use: large, medium, thumb, or ocr"
      exit 1
    end

    # Setup logging - tee stdout to log file
    log_path = Rails.root.join("log", "media_process_variants.log")
    file = File.open(log_path, "w")
    file.sync = true

    original_stdout = $stdout
    $stdout = Class.new do
      def initialize(file, original)
        @file = file
        @original = original
      end
      def write(str)
        @file.write(str)
        @original.write(str)
      end
      def flush
        @file.flush
        @original.flush
      end
    end.new(file, original_stdout)

    at_exit { $stdout = original_stdout; file.close }

    log = ->(msg) {
      puts "[#{Time.current.strftime('%Y-%m-%d %H:%M:%S')}] [ProcessVariants] #{msg}"
    }

    format_duration = ->(seconds) {
      return "0s" if seconds <= 0
      minutes = (seconds / 60).to_i
      secs = (seconds % 60).to_i
      minutes > 0 ? "#{minutes}m #{secs}s" : "#{secs}s"
    }

    photos = ContentMedia.photos.originals.where.not(s3_key: nil)
    total = photos.count

    log.call "Starting :#{size} variant processing for #{total} photos"
    log.call "Log file: #{log_path}"

    # Get the variation digest for this size to check if already processed
    variant_config = {
      large: { resize_to_limit: [1200, 1200] },
      medium: { resize_to_limit: [800, 800] },
      thumb: { resize_to_limit: [300, 300] },
      ocr: { resize_to_limit: [1500, 1500] }
    }
    target_digest = ActiveStorage::Variation.new(variant_config[size]).digest

    processed = 0
    failed = 0
    skipped = 0
    already_done = 0
    start_time = Time.current

    photos.find_each.with_index do |media, idx|
      begin
        # Idempotency: skip if variant already exists
        if media.file.blob.variant_records.exists?(variation_digest: target_digest)
          already_done += 1
        else
          media.process_variant!(size)
          processed += 1
        end
      rescue ActiveStorage::InvariableError
        skipped += 1
      rescue => e
        failed += 1
        log.call "ERROR media #{media.id}: #{e.class}: #{e.message}"
        log.call "    #{e.backtrace.first(20).join("\n    ")}"
      end

      # Progress every 50 items or at end
      if (idx + 1) % 50 == 0 || idx == total - 1
        elapsed = Time.current - start_time
        rate = (idx + 1) / elapsed
        remaining = (total - idx - 1) / rate
        pct = ((idx + 1) * 100.0 / total).round(1)
        log.call "[#{idx + 1}/#{total}] (#{pct}%) ETA: #{format_duration.call(remaining)} - new: #{processed}, exist: #{already_done}, skip: #{skipped}, fail: #{failed}"
      end
    end

    elapsed = Time.current - start_time
    log.call "Complete in #{format_duration.call(elapsed)}!"
    log.call "  New: #{processed}, Already done: #{already_done}, Skipped (invariable): #{skipped}, Failed: #{failed}"
    file.close
  end

  desc "Check images that would need resizing for OCR (>5MB)"
  task check_large_images: :environment do
    large = ContentMedia.photos.originals.select(&:needs_resize_for_ocr?)
    puts "Found #{large.count} images >5MB that need resizing for OCR:"
    large.each do |m|
      size_mb = (m.file.blob.byte_size / 1.megabyte.to_f).round(2)
      puts "  #{m.id}: #{size_mb}MB - #{m.original_url&.truncate(60)}"
    end
  end


  desc "Fix video metadata from XPost (preview_image_url)"
  task fix_video_metadata: :environment do
    videos = ContentMedia.videos.where(thumbnail_id: nil)
      .where("metadata->>'preview_image_url' IS NULL")
    puts "Checking #{videos.count} videos for missing preview_image_url..."

    fixed = 0
    videos.find_each do |v|
      media_key = v.metadata&.dig("media_key")
      next unless media_key

      # Find XPost with this media
      xpost = XPost.where("raw_api_response::text LIKE ?", "%#{media_key}%").first
      next unless xpost

      # Find the media in the XPost
      media_includes = xpost.raw_api_response["_media_includes"] || []
      media = media_includes.find { |m| m["media_key"] == media_key }

      if media && media["preview_image_url"]
        v.metadata["preview_image_url"] = media["preview_image_url"]
        v.metadata["variants"] = media["variants"]
        v.metadata["duration_millis"] = media["duration_millis"]
        v.save!
        puts "  Fixed video #{v.id}: #{media['preview_image_url'].truncate(50)}"
        fixed += 1
      end
    end

    puts "\nFixed #{fixed} videos. Run media:backfill_thumbnails to download them."
  end

  desc "Backfill video thumbnails"
  task backfill_thumbnails: :environment do
    require "net/http"
    require "digest"

    videos = ContentMedia.videos.where(thumbnail_id: nil)
    puts "Found #{videos.count} videos needing thumbnails"

    videos.find_each.with_index do |video, idx|
      # For archive videos, original_url is the thumbnail
      # For new X API videos, check metadata["preview_image_url"]
      thumbnail_url = video.metadata&.dig("preview_image_url") || video.original_url

      # Skip if thumbnail URL looks like a video file
      next if thumbnail_url&.match?(/\.mp4|video\.twimg/)
      next unless thumbnail_url&.match?(/thumb|\.jpg|\.png|\.jpeg/i)

      puts "[#{idx + 1}/#{videos.count}] Video #{video.id}: #{thumbnail_url&.truncate(50)}"

      begin
        uri = URI.parse(thumbnail_url)
        http = Net::HTTP.new(uri.host, uri.port)
        http.use_ssl = (uri.scheme == "https")
        http.open_timeout = 10
        http.read_timeout = 30

        request = Net::HTTP::Get.new(uri.request_uri)
        request["User-Agent"] = "Mozilla/5.0"

        response = http.request(request)
        unless response.is_a?(Net::HTTPSuccess)
          puts "  → HTTP #{response.code}"
          next
        end

        content_hash = Digest::SHA256.hexdigest(response.body)

        # Check for duplicate
        existing = ContentMedia.find_by(content_hash: content_hash)
        if existing
          puts "  → Duplicate of #{existing.id}"
          video.update!(thumbnail: existing)
          next
        end

        # Create new thumbnail
        thumbnail = ContentMedia.create!(
          content_source: video.content_source,
          media_type: :photo,
          position: video.position,
          original_url: thumbnail_url,
          metadata: { "source" => "video_thumbnail_backfill" },
          content_hash: content_hash
        )

        s3_key = thumbnail.generate_s3_key
        thumbnail.file.attach(
          io: StringIO.new(response.body),
          filename: File.basename(URI.parse(thumbnail_url).path),
          content_type: response["content-type"] || "image/jpeg",
          key: s3_key
        )
        thumbnail.update!(s3_key: s3_key)
        video.update!(thumbnail: thumbnail)

        puts "  → Created thumbnail #{thumbnail.id}"
      rescue => e
        puts "  → ERROR: #{e.message}"
      end
    end

    puts "\nDone!"
    puts "Videos with thumbnails: #{ContentMedia.videos.where.not(thumbnail_id: nil).count}"
  end
end
