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
  queue_as :high
  limits_concurrency to: 1, key: ->(bundle_id, _opts = {}) { "bundle_resync_#{bundle_id}" }

  def perform(bundle_id, options = {})
    bundle = ContentBundle.find(bundle_id)
    verbose = options.fetch(:verbose, false)

    log "━━━━ [BundleResyncJob] Resyncing bundle ##{bundle_id} ━━━━" if verbose

    # Process each content source
    bundle.content_bundle_items.each do |item|
      source = item.content_source
      log "  Processing [ContentSource:#{source.id}] type=#{source.source_type}" if verbose

      case source.source_type
      when "pdf_document"
        resync_pdf(source, verbose: verbose)
      when "article"
        resync_article(source, verbose: verbose)
      else
        log "    Skipping #{source.source_type} (no resync needed)" if verbose
      end
    end

    # OCR any media that needs it
    ocr_count = ocr_media(bundle, verbose: verbose)
    log "  OCR'd #{ocr_count} media items" if verbose

    # Rebuild bundle metadata
    ContentBundleBuilder.rebuild_metadata(bundle)
    log "  Rebuilt bundle metadata" if verbose

    # Regenerate formatted context
    bundle.regenerate_formatted_context!
    log "  Regenerated formatted context" if verbose

    log "━━━━ [BundleResyncJob] Done ━━━━" if verbose
    bundle
  end

  private

  def resync_pdf(source, verbose: false)
    service = PdfExtractionService.new(source, verbose: verbose)
    service.extract!
    log "    Re-extracted PDF: #{source.content_media.pdf_charts.count} charts" if verbose
  rescue => e
    log "    PDF extraction failed: #{e.message}" if verbose
    Sentry.capture_exception(e, level: :warning, extra: { source_id: source.id })
  end

  def resync_article(source, verbose: false)
    result = FirecrawlService.scrape(source.source_url)
    if result[:success] && result[:markdown].present?
      source.update!(
        raw_content: result[:markdown],
        metadata: source.metadata.merge(result[:metadata] || {})
      )
      ContentIngestionService.new(source).ingest
      log "    Re-crawled article: #{result[:markdown].length} chars" if verbose
    else
      log "    Article crawl failed: #{result[:error]}" if verbose
    end
  rescue => e
    log "    Article resync failed: #{e.message}" if verbose
    Sentry.capture_exception(e, level: :warning, extra: { source_id: source.id })
  end

  def ocr_media(bundle, verbose: false)
    count = 0
    extractor = MediaTextExtractor.new(verbose: verbose)
    bundle.content_bundle_items.each do |item|
      item.content_source.content_media.needs_ocr.each do |media|
        extractor.extract_text(media)
        count += 1
      end
    end
    count
  end

  def log(message)
    Rails.logger.info message
  end
end
