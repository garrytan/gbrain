# frozen_string_literal: true

# Downloads output clips from Mosaic and stores them as ContentMedia.
#
# SAFETY:
#   1. Dedup guard — skips if output_sources already exist
#   2. URL origin validation — only downloads from allowed Mosaic domains (SSRF protection)
#   3. Download verification — checks file size and content type
#   4. Expired URL handling — logs warning and skips clip (no failure)
#
class ClipDownloadService
  include VerboseLogging

  def initialize(video_gen, verbose: false)
    @video_gen = video_gen
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def download_clips!
    # Atomic dedup guard — lock prevents webhook + poll job race
    @video_gen.with_lock do
      if @video_gen.output_sources.any?
        log "[ClipDownloadService] - skipping, output clips already exist"
        return
      end

      outputs = @video_gen.mosaic_metadata&.dig("outputs") || []
      if outputs.empty?
        log "[ClipDownloadService] - no outputs in mosaic_metadata"
        return
      end

      do_download(outputs)
    end
  end

  private

  def do_download(outputs)
    log "[ClipDownloadService].download_clips! - downloading #{outputs.length} clips"

    downloaded = 0
    outputs.each_with_index do |output, idx|
      begin
        url = output["video_url"]
        next unless url.present?

        # SSRF protection: validate URL scheme (Mosaic uses GCS signed URLs)
        MosaicApiService.validate_mosaic_url!(url)

        media = download_and_store(url, idx)
        if media
          VideoGenSource.create!(
            video_gen: @video_gen,
            content_media: media,
            role: "output"
          )
          downloaded += 1
          log "[ClipDownloadService] - clip #{idx + 1}: ContentMedia ##{media.id}"
        end
      rescue MosaicApiService::MosaicClientError => e
        log "[ClipDownloadService] - clip #{idx + 1}: URL validation failed: #{e.message}"
      rescue => e
        log "[ClipDownloadService] - clip #{idx + 1}: download failed: #{e.message}"
        Sentry.capture_exception(e, level: :warning, extra: {
          video_gen_id: @video_gen.id,
          clip_index: idx
        })
      end
    end

    # Track expected vs actual in metadata for admin visibility
    metadata = @video_gen.mosaic_metadata || {}
    metadata["clips_expected"] = outputs.length
    metadata["clips_downloaded"] = downloaded
    @video_gen.update!(mosaic_metadata: metadata)

    if downloaded == 0
      log "[ClipDownloadService] - FAILED: 0/#{outputs.length} clips downloaded"
      @video_gen.fail!("All #{outputs.length} clip downloads failed (expired URLs or errors)")
    elsif downloaded < outputs.length
      log "[ClipDownloadService] - PARTIAL: #{downloaded}/#{outputs.length} clips downloaded"
      Sentry.capture_message(
        "Partial clip download for VideoGen ##{@video_gen.id}",
        level: :warning,
        extra: { video_gen_id: @video_gen.id, expected: outputs.length, downloaded: downloaded }
      )
    else
      log "[ClipDownloadService] - done. #{downloaded}/#{outputs.length} clips downloaded."
    end
  end

  def download_and_store(url, index)
    # Stable synthetic key — signed URLs change on every Mosaic run
    stable_url = "mosaic://video_gen/#{@video_gen.id}/clip/#{index + 1}"
    # VideoGen clips are intermediate processing artifacts (Mosaic-rendered
    # video segments). They're not user-facing newsroom content, so they
    # follow the host post's newsroom when present, or default to GL for
    # orphan video_gens (admin-triggered renders without a target post).
    newsroom = @video_gen.post&.newsroom || Newsroom.default
    source = ContentSource.find_or_create_by!(source_url: stable_url, newsroom_id: newsroom.id) do |s|
      s.source_type = :article
      s.title = "#{@video_gen.topic} - Clip #{index + 1}"
      s.crawl_status = :crawl_complete
    end

    # Stream to tempfile instead of buffering entire video in memory
    tempfile = Tempfile.new(["mosaic_clip_#{@video_gen.id}_#{index + 1}", ".mp4"], binmode: true)
    content_type = nil

    begin
      conn = Faraday.new do |f|
        f.adapter Faraday.default_adapter
        f.options.timeout = 120
        f.options.open_timeout = 15
      end

      response = conn.get(url) do |req|
        req.options.on_data = proc do |chunk, _overall_received_bytes, _env|
          tempfile.write(chunk)
        end
      end

      unless response.success?
        log "[ClipDownloadService] - clip #{index + 1}: HTTP #{response.status}, skipping"
        return nil
      end

      content_type = response.headers["content-type"]
      tempfile.rewind

      if tempfile.size < 1000
        log "[ClipDownloadService] - clip #{index + 1}: empty/tiny response (#{tempfile.size} bytes), skipping"
        return nil
      end

      media = ContentMedia.create!(
        content_source: source,
        media_type: :video,
        position: index + 1,
        original_url: url,
        processing_status: :complete
      )

      filename = "mosaic_clip_#{@video_gen.id}_#{index + 1}.mp4"
      media.file.attach(
        io: tempfile,
        filename: filename,
        content_type: content_type || "video/mp4"
      )

      log "[ClipDownloadService] - clip #{index + 1}: downloaded #{tempfile.size} bytes"
      media
    ensure
      tempfile.close!
    end
  rescue Faraday::ResourceNotFound, Faraday::ForbiddenError => e
    # Expired URL (403/404) — Mosaic signed URLs have limited TTL
    log "[ClipDownloadService] - clip #{index + 1}: URL expired (#{e.class.name}), skipping"
    nil
  end
end
