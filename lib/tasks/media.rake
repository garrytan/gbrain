namespace :media do
  desc "Pre-process image variants (large, medium, thumb) and store in S3"
  task :process_variants, [:size] => :environment do |_, args|
    size = (args[:size] || "large").to_sym
    unless size.in?([:large, :medium, :thumb, :ocr])
      puts "Invalid size. Use: large, medium, thumb, or ocr"
      exit 1
    end

    photos = ContentMedia.photos.originals.where.not(s3_key: nil)
    total = photos.count
    puts "Processing :#{size} variant for #{total} photos..."

    processed = 0
    failed = 0
    photos.find_each.with_index do |media, idx|
      begin
        media.process_variant!(size)
        processed += 1
        if (idx + 1) % 50 == 0
          puts "  [#{idx + 1}/#{total}] Processed #{processed}, failed #{failed}"
        end
      rescue => e
        failed += 1
        puts "  ERROR media #{media.id}: #{e.message}"
      end
    end

    puts "\nDone! Processed: #{processed}, Failed: #{failed}"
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
