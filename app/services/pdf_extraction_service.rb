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
    if result[:images]&.any?
      @extracted_images = result[:images]
      source.update!(
        metadata: (source.metadata || {}).merge(
          "pdf_images" => result[:images]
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

    indent do
      log "[PdfExtractionService:ContentSource:#{source.id}].extract_images! - creating #{images.count} ContentMedia for charts"
    end

    success = true
    images.each_with_index do |img, idx|
      begin
        media = ContentMedia.create!(
          content_source: source,
          media_type: :pdf_chart,
          source_id: SecureRandom.uuid,
          position: idx + 1,
          processing_status: :complete,
          visual_description: build_visual_description(img),
          extracted_text: img["extracted_data"],
          metadata: {
            page: img["page"],
            chart_type: img["type"],
            short_description: img["short_description"],
            detailed_description: img["detailed_description"]
          }
        )

        indent do
          indent do
            log "[ContentMedia:#{media.id}].create! - pdf_chart, page #{img['page']}, type=#{img['type']}"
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

  def build_visual_description(img)
    parts = []
    parts << "#{img['type']&.titleize || 'Figure'}" if img["type"]
    parts << ": #{img['short_description']}" if img["short_description"].present?
    parts << "\n\n#{img['detailed_description']}" if img["detailed_description"].present?
    parts.join
  end
end
