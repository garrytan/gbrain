# Processes uploaded PDF files after upload.
#
# Pipeline:
#   1. PdfHostingService — upload to S3 for CDN access
#   2. PdfExtractionService — Mistral OCR for text + chart extraction
#   3. Update source with extracted content
#
class ProcessUploadedPdfJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  def proctitle_description
    media_id = arguments.first
    "ProcessUploadedPdfJob(ContentMedia##{media_id})"
  end

  def perform(media_id)
    media = ContentMedia.find_by(id: media_id)
    return unless media&.file&.attached?

    source = media.content_source
    return unless source

    Rails.logger.info "[ProcessUploadedPdfJob] Processing PDF media #{media_id}"

    # Step 1: Host on S3 via PdfHostingService
    begin
      hosting = PdfHostingService.new(source)
      hosting.host!
      Rails.logger.info "[ProcessUploadedPdfJob] PDF hosted: #{hosting.public_url}"
    rescue => e
      Rails.logger.warn "[ProcessUploadedPdfJob] Hosting failed (non-fatal): #{e.message}"
    end

    # Step 2: Extract text via PdfExtractionService
    begin
      media.update!(processing_status: :processing_ocr)
      extraction = PdfExtractionService.new(source)
      extraction.extract!
      Rails.logger.info "[ProcessUploadedPdfJob] PDF text extracted"
    rescue => e
      Rails.logger.warn "[ProcessUploadedPdfJob] Extraction failed (non-fatal): #{e.message}"
    end

    # Step 3: Update media with extracted text from source
    media.update!(
      extracted_text: source.reload.raw_content&.truncate(5000),
      processing_status: :complete
    )

    Rails.logger.info "[ProcessUploadedPdfJob] Completed PDF media #{media_id}"
  rescue => e
    Rails.logger.error "[ProcessUploadedPdfJob] #{media_id}: #{e.class} - #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
    media&.update!(processing_status: :error, last_error: e.message)
  end
end
