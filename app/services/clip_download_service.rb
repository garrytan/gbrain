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
    # Dedup guard
    if @video_gen.output_sources.any?
      log "[ClipDownloadService] - skipping, output clips already exist"
      return
    end

    outputs = @video_gen.mosaic_metadata&.dig("outputs") || []
    if outputs.empty?
      log "[ClipDownloadService] - no outputs in mosaic_metadata"
      return
    end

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

    if downloaded == 0
      log "[ClipDownloadService] - WARNING: 0 clips downloaded successfully"
    else
      log "[ClipDownloadService] - done. #{downloaded}/#{outputs.length} clips downloaded."
    end
  end

  private

  def download_and_store(url, index)
    # Create a content source for this clip
    source = ContentSource.create!(
      source_url: url,
      source_type: :article,
      title: "#{@video_gen.topic} - Clip #{index + 1}",
      crawl_status: :crawl_complete
    )

    media = ContentMediaProcessor.download_and_attach(
      source, url, media_type: :video
    )

    return nil unless media

    # Verify download
    unless media.file.attached? && media.file.blob.byte_size > 0
      log "[ClipDownloadService] - clip #{index + 1}: empty file, skipping"
      return nil
    end

    media
  rescue Faraday::ResourceNotFound, Faraday::ForbiddenError => e
    # Expired URL (403/404) — Mosaic signed URLs have limited TTL
    log "[ClipDownloadService] - clip #{index + 1}: URL expired (#{e.class.name}), skipping"
    nil
  end
end
