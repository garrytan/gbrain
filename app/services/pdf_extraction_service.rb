# Orchestrates PDF extraction: download, OCR, chart extraction, summarization
#
# Pipeline:
#   1. Download PDF from URL
#   2. Extract text via Mistral OCR
#   3. Extract charts/graphs as ContentMedia
#   4. Calculate word count
#   5. Trigger summarization if >20k words
#
# Usage:
#   service = PdfExtractionService.new(content_source, verbose: true)
#   service.extract!
#
class PdfExtractionService
  include VerboseLogging
  include GracefulShutdown

  def kill_file_name
    "pdf"
  end

  SUMMARY_WORD_THRESHOLD = 20_000

  attr_reader :source, :verbose

  def initialize(source, verbose: false)
    @source = source
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Main entry point - extracts text and charts from the PDF
  def extract!
    log "[PdfExtractionService:ContentSource:#{source.id}].extract! - starting"
    indent do
      log "[PdfExtractionService:ContentSource:#{source.id}].extract! - URL: #{source.source_url.truncate(60)}"
    end

    source.mark_crawling!

    text_success = extract_text!
    image_success = extract_images!

    # Determine extraction status based on results
    extraction_status = case [text_success, image_success]
                        when [true, true] then :extraction_complete
                        when [true, false] then :extraction_text_only
                        when [false, true] then :extraction_images_only
                        else :extraction_failed
                        end

    source.update!(extraction_status: extraction_status)

    if text_success
      source.mark_crawl_complete!
      indent do
        log "[PdfExtractionService:ContentSource:#{source.id}].extract! - word_count: #{source.word_count}, threshold: #{SUMMARY_WORD_THRESHOLD}"
      end

      # Trigger summarization if needed
      if source.needs_summary?
        indent do
          log "[PdfExtractionService:ContentSource:#{source.id}].extract! - triggering summarization"
        end
        ContentSummarizer.new(source, verbose: @verbose).summarize!
      end
    else
      source.mark_crawl_error!("Text extraction failed")
    end

    log "[PdfExtractionService:ContentSource:#{source.id}].extract! - DONE, status=#{extraction_status}"
    source
  rescue => e
    log "[PdfExtractionService:ContentSource:#{source.id}].extract! - ERROR: #{e.class}: #{e.message}"
    source.mark_crawl_error!(e.message)
    raise
  end

  private

  def extract_text!
    ocr_service = MistralOcrService.new(verbose: @verbose)
    result = ocr_service.extract_from_url(source.source_url)

    unless result[:success]
      indent do
        log "[PdfExtractionService:ContentSource:#{source.id}].extract_text! - FAILED: #{result[:error]}"
      end
      return false
    end

    # Store extracted text
    word_count = result[:text].to_s.split(/\s+/).count

    source.update!(
      raw_content: result[:text],
      pdf_page_count: result[:pages],
      pdf_extraction_method: result[:method],
      word_count: word_count
    )

    # Store image descriptions in metadata for later use
    # Convert symbol keys to strings for JSON storage
    if result[:images]&.any?
      @extracted_images = result[:images]
      string_keyed_images = result[:images].map { |img| img.transform_keys(&:to_s) }
      source.update!(
        metadata: (source.metadata || {}).merge(
          "pdf_images" => string_keyed_images
        )
      )
    end

    indent do
      log "[PdfExtractionService:ContentSource:#{source.id}].extract_text! - text extracted: #{result[:text]&.length || 0} chars, #{result[:pages]} pages"
    end

    true
  rescue => e
    indent do
      log "[PdfExtractionService:ContentSource:#{source.id}].extract_text! - ERROR: #{e.class}: #{e.message}"
    end
    false
  end

  def extract_images!
    images = @extracted_images || source.metadata&.dig("pdf_images") || []
    return true if images.empty?

    # Delete existing pdf_chart media for idempotent re-extraction
    existing_count = source.content_media.pdf_charts.count
    if existing_count > 0
      indent do
        log "[PdfExtractionService:ContentSource:#{source.id}].extract_images! - removing #{existing_count} existing charts"
      end
      source.content_media.pdf_charts.destroy_all
    end

    indent do
      log "[PdfExtractionService:ContentSource:#{source.id}].extract_images! - creating #{images.count} ContentMedia for charts"
    end

    success = true
    images.each_with_index do |img, idx|
      # Support both symbol keys (from MistralOcrService) and string keys (from metadata)
      img = img.with_indifferent_access if img.respond_to?(:with_indifferent_access)

      begin
        media = ContentMedia.create!(
          content_source: source,
          media_type: :pdf_chart,
          source_id: SecureRandom.uuid,
          position: idx + 1,
          processing_status: :complete,
          visual_description: build_visual_description(img),
          extracted_text: img[:extracted_data],
          metadata: {
            page: img[:page],
            chart_type: img[:type],
            short_description: img[:short_description],
            detailed_description: img[:detailed_description]
          }
        )

        # Attach the image if base64 data is available
        if img[:base64].present?
          attach_base64_image(media, img[:base64], img[:page], idx)
        end

        indent do
          indent do
            attached_status = media.attached_file.attached? ? "attached" : "no file"
            log "[ContentMedia:#{media.id}].create! - pdf_chart, page #{img[:page]}, type=#{img[:type]}, #{attached_status}"
          end
        end
      rescue => e
        indent do
          indent do
            log "[PdfExtractionService:ContentSource:#{source.id}].extract_images! - ERROR creating media: #{e.message}"
          end
        end
        success = false
      end
    end

    success
  rescue => e
    indent do
      log "[PdfExtractionService:ContentSource:#{source.id}].extract_images! - ERROR: #{e.class}: #{e.message}"
    end
    false
  end

  def attach_base64_image(media, base64_data, page_num, idx)
    # Extract content type from data URL if present (e.g., "data:image/jpeg;base64,...")
    content_type_from_url = base64_data.match(/\Adata:([^;]+);base64,/)&.[](1)

    # Strip data URL prefix
    raw_base64 = base64_data.sub(/\Adata:[^;]+;base64,/, "")

    # Decode base64 and attach as image
    image_data = Base64.decode64(raw_base64)

    # Use content type from URL or detect from magic bytes
    content_type = content_type_from_url || detect_image_type(image_data)
    extension = content_type.split("/").last
    filename = "pdf_chart_page#{page_num}_#{idx + 1}.#{extension}"

    media.attached_file.attach(
      io: StringIO.new(image_data),
      filename: filename,
      content_type: content_type
    )

    # Generate and set S3 key for URL generation
    s3_key = "content_media/#{media.source_id}.#{extension}"
    media.update!(s3_key: s3_key)
  rescue => e
    indent do
      indent do
        log "[PdfExtractionService:ContentSource:#{source.id}].attach_base64_image - ERROR: #{e.class}: #{e.message}"
        log "[PdfExtractionService:ContentSource:#{source.id}].attach_base64_image - #{e.backtrace.first(3).join(' | ')}"
      end
    end
  end

  def detect_image_type(data)
    # Check magic bytes for common image formats
    case data[0, 8].bytes
    when ->(b) { b[0..2] == [0xFF, 0xD8, 0xFF] }
      "image/jpeg"
    when ->(b) { b[0..7] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] }
      "image/png"
    when ->(b) { b[0..5] == [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] || b[0..5] == [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] }
      "image/gif"
    when ->(b) { b[0..3] == [0x52, 0x49, 0x46, 0x46] && data[8..11] == "WEBP" }
      "image/webp"
    else
      "image/png"  # Default to PNG
    end
  end

  def build_visual_description(img)
    img = img.with_indifferent_access if img.respond_to?(:with_indifferent_access)
    parts = []
    parts << "#{img[:type]&.titleize || 'Figure'}" if img[:type]
    parts << ": #{img[:short_description]}" if img[:short_description].present?
    parts << "\n\n#{img[:detailed_description]}" if img[:detailed_description].present?
    parts.join
  end
end
