class ProcessUploadedMediaJob < ApplicationJob
  queue_as :high  # Fast feedback for user

  def proctitle_description
    media_id = arguments.first
    "ProcessUploadedMediaJob(ContentMedia##{media_id})"
  end

  def perform(media_id)
    media = ContentMedia.find_by(id: media_id)
    return unless media&.photo? && media.file.attached?

    Rails.logger.info "[ProcessUploadedMediaJob] Processing media #{media_id}"

    # 1. Extract dimensions
    extract_dimensions(media)

    # 2. Run OCR + visual description via existing service
    media.update!(processing_status: :processing_ocr)
    MediaTextExtractor.new(verbose: false).extract_text(media)

    # 3. Update parent ContentSource with OCR text for search/context
    if media.content_source&.uploaded_image?
      media.content_source.update!(
        raw_content: media.visual_description.presence || media.extracted_text.presence || "Uploaded image"
      )
    end

    media.update!(processing_status: :complete)
    Rails.logger.info "[ProcessUploadedMediaJob] Completed media #{media_id}"
  rescue => e
    Rails.logger.error "[ProcessUploadedMediaJob] #{media_id}: #{e.class} - #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
    media&.update!(processing_status: :error, last_error: e.message)
  end

  private

  def extract_dimensions(media)
    return unless media.file.attached?

    tempfile = Tempfile.new(["img", ".tmp"], binmode: true)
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
end
