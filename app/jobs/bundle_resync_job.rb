# Resyncs a content bundle by reprocessing all its content sources
#
# For each content source in the bundle:
#   - PDF: Re-extract text and images via MistralOcrService
#   - Article: Recrawl via FirecrawlService
#   - Tweet: Skip (tweets are immutable)
#   - YouTube: Skip (transcripts don't change)
#
# Then:
#   - OCR any media that needs vision analysis
#   - Rebuild bundle metadata
#   - Regenerate formatted context
#
class BundleResyncJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Pipeline
  limits_concurrency to: 1, key: ->(bundle_id, _opts = {}) { "bundle_resync_#{bundle_id}" }

  def proctitle_description
    bundle_id = arguments.first
    "BundleResyncJob(Bundle##{bundle_id})"
  end

  def perform(bundle_id, options = {})
    bundle = ContentBundle.find(bundle_id)
    @verbose = options.fetch(:verbose, false)

    # Start tracking
    start_processing_run!(target: bundle)

    log "━━━━ [BundleResyncJob] Resyncing bundle ##{bundle_id} ━━━━" if @verbose

    # Process each content source
    bundle.content_bundle_items.each do |item|
      source = item.content_source
      log "  Processing [ContentSource:#{source.id}] type=#{source.source_type}" if @verbose

      case source.source_type
      when "pdf_document"
        resync_pdf(source)
      when "article"
        resync_article(source)
      else
        log "    Skipping #{source.source_type} (no resync needed)" if @verbose
      end
    end

    # OCR any media that needs it
    ocr_count = ocr_media(bundle)
    log "  OCR'd #{ocr_count} media items" if @verbose

    # Rebuild bundle metadata
    ContentBundleBuilder.rebuild_metadata(bundle)
    log "  Rebuilt bundle metadata" if @verbose

    # Regenerate formatted context
    bundle.regenerate_formatted_context!
    log "  Regenerated formatted context" if @verbose

    log "━━━━ [BundleResyncJob] Done ━━━━" if @verbose
    complete_processing_run!(final_step: "complete")
    bundle

  rescue => e
    fail_processing_run!(error: e, final_step: "failed")
    raise
  end

  private

  def resync_pdf(source)
    with_outcome(:crawl, content_source: source, service_name: "mistral_ocr") do
      service = PdfExtractionService.new(source, verbose: @verbose)
      service.extract!
      log "    Re-extracted PDF: #{source.content_media.pdf_charts.count} charts" if @verbose
    end
  rescue => e
    log "    PDF extraction failed: #{e.message}" if @verbose
    Sentry.capture_exception(e, level: :warning, extra: { source_id: source.id })
    record_failure(operation_type: :crawl, error: e, content_source: source, service_name: "mistral_ocr")
  end

  def resync_article(source)
    with_outcome(:crawl, content_source: source, service_name: "firecrawl") do
      result = FirecrawlService.scrape(source.source_url)
      if result[:success] && result[:markdown].present?
        source.update!(
          raw_content: result[:markdown],
          metadata: source.metadata.merge(result[:metadata] || {})
        )
        ContentIngestionService.new(source).ingest
        log "    Re-crawled article: #{result[:markdown].length} chars" if @verbose
      else
        raise "Article crawl failed: #{result[:error]}"
      end
    end
  rescue => e
    log "    Article resync failed: #{e.message}" if @verbose
    Sentry.capture_exception(e, level: :warning, extra: { source_id: source.id })
  end

  def ocr_media(bundle)
    count = 0
    extractor = MediaTextExtractor.new(verbose: @verbose)
    bundle.content_bundle_items.each do |item|
      item.content_source.content_media.needs_ocr.each do |media|
        with_outcome(:image_ocr, content_media: media, service_name: "claude_vision") do
          extractor.extract_text(media)
        end
        count += 1
      rescue => e
        log "    OCR failed for media #{media.id}: #{e.message}" if @verbose
      end
    end
    count
  end

  def log(message)
    Rails.logger.info message
  end
end
