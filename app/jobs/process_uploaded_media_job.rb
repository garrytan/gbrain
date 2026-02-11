# Processes uploaded media (images + videos) after upload.
#
# Pipeline:
#   ┌─────────┐
#   │ photo?  │ video?
#   ▼         ▼
#  OCR      1. extract_video_duration (ffprobe)
#  path     2. reencode_video (H.264/CRF 28)
# (as-is)   3. VideoFrameExtractor (thumbnail)
#            4. VideoTranscriber (Whisper)
#
class ProcessUploadedMediaJob < ApplicationJob
  queue_as :high  # Fast feedback for user

  def proctitle_description
    media_id = arguments.first
    "ProcessUploadedMediaJob(ContentMedia##{media_id})"
  end

  def perform(media_id)
    media = ContentMedia.find_by(id: media_id)
    return unless media&.file&.attached?
    return unless media.photo? || media.video?

    Rails.logger.info "[ProcessUploadedMediaJob] Processing #{media.media_type} media #{media_id}"

    if media.photo?
      process_photo(media)
    elsif media.video?
      process_video(media)
    end

    update_source_description(media)
    media.update!(processing_status: :complete)
    Rails.logger.info "[ProcessUploadedMediaJob] Completed media #{media_id}"
  rescue => e
    Rails.logger.error "[ProcessUploadedMediaJob] #{media_id}: #{e.class} - #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
    media&.update!(processing_status: :error, last_error: e.message)
  end

  private

  def process_photo(media)
    extract_dimensions(media)
    media.update!(processing_status: :processing_ocr)
    MediaTextExtractor.new(verbose: false).extract_text(media)
  end

  def process_video(media)
    extract_video_duration(media)
    reencode_video(media)
    media.update!(processing_status: :processing_ocr)
    VideoFrameExtractor.extract(media, 0)
    media.update!(processing_status: :processing_transcription)
    VideoTranscriber.new(verbose: false).transcribe_single(media)
  end

  def extract_dimensions(media)
    return unless media.file.attached?

    tempfile = Tempfile.new([ "img", ".tmp" ], binmode: true)
    tempfile.write(media.file.download)
    tempfile.rewind

    image = MiniMagick::Image.new(tempfile.path)
    media.update!(metadata: media.metadata.to_h.merge(
      "width" => image.width,
      "height" => image.height
    ))

    Rails.logger.info "[ProcessUploadedMediaJob] Extracted dimensions: #{image.width}x#{image.height}"
  ensure
    tempfile&.close
    tempfile&.unlink
  end

  def extract_video_duration(media)
    Rails.logger.info "[ProcessUploadedMediaJob] Extracting duration for video #{media.id}"
    tempfile = Tempfile.new([ "vid", ".mp4" ], binmode: true)
    tempfile.write(media.file.download)
    tempfile.rewind

    require "open3"
    stdout, _stderr, _status = Open3.capture3(
      "ffprobe", "-v", "error", "-show_entries", "format=duration",
      "-of", "csv=p=0", tempfile.path
    )
    duration_s = stdout.strip.to_f
    media.update!(metadata: media.metadata.to_h.merge(
      "duration_millis" => (duration_s * 1000).round
    ))
    Rails.logger.info "[ProcessUploadedMediaJob] Duration: #{duration_s}s"
  ensure
    tempfile&.close
    tempfile&.unlink
  end

  def reencode_video(media)
    Rails.logger.info "[ProcessUploadedMediaJob] Re-encoding video #{media.id}"
    tempfile = Tempfile.new([ "vid_in", ".mp4" ], binmode: true)
    tempfile.write(media.file.download)
    tempfile.rewind
    original_size = tempfile.size

    outfile = Tempfile.new([ "vid_out", ".mp4" ])
    outpath = outfile.path
    outfile.close  # ffmpeg writes to this path

    require "open3"
    _stdout, stderr, status = Open3.capture3(
      "ffmpeg", "-y", "-i", tempfile.path,
      "-c:v", "libx264", "-crf", "28", "-preset", "medium",
      "-c:a", "aac", "-b:a", "128k",
      "-movflags", "+faststart",
      outpath
    )

    unless status.success? && File.exist?(outpath) && File.size(outpath) > 0
      Rails.logger.warn "[ProcessUploadedMediaJob] Re-encode failed for #{media.id}: #{stderr&.truncate(200)}"
      return  # Non-fatal — keep original
    end

    compressed_size = File.size(outpath)
    # Only replace if we actually saved space (>10% reduction)
    if compressed_size < original_size * 0.9
      media.file.attach(
        io: File.open(outpath),
        filename: media.file.filename.to_s.sub(/\.[^.]+$/, ".mp4"),
        content_type: "video/mp4"
      )
      media.update!(metadata: media.metadata.to_h.merge(
        "original_size_bytes" => original_size,
        "compressed_size_bytes" => compressed_size,
        "compression_ratio" => (original_size.to_f / compressed_size).round(2)
      ))
      Rails.logger.info "[ProcessUploadedMediaJob] Re-encoded #{media.id}: #{original_size} -> #{compressed_size} bytes (#{((1 - compressed_size.to_f / original_size) * 100).round(1)}% reduction)"
    else
      Rails.logger.info "[ProcessUploadedMediaJob] Skipping re-encode for #{media.id}: no meaningful size reduction"
    end
  ensure
    tempfile&.close
    tempfile&.unlink
    FileUtils.rm_f(outpath) if defined?(outpath) && outpath
  end

  def update_source_description(media)
    return unless media.content_source&.uploaded_image?
    label = media.video? ? "Uploaded video" : "Uploaded image"
    media.content_source.update!(
      raw_content: media.visual_description.presence || media.extracted_text.presence || label
    )
  end
end
