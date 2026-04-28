namespace :pdf do
  desc "Show PDF extraction statistics"
  task stats: :environment do
    pdfs = ContentSource.where(source_type: :pdf_document)

    puts "PDF Document Statistics:"
    puts "  Total: #{pdfs.count}"
    puts "  Complete: #{pdfs.where(extraction_status: 'complete').count}"
    puts "  Text only: #{pdfs.where(extraction_status: 'text_only').count}"
    puts "  Failed: #{pdfs.where(extraction_status: 'failed').count}"
    puts "  Pending: #{pdfs.where(extraction_status: 'pending').count}"
    puts ""
    puts "  With summary: #{pdfs.where.not(generated_summary: nil).count}"
    puts "  Needs summary (>20k words): #{pdfs.needs_summary.count}"
    puts ""
    puts "  Hosted in S3: #{PdfHostedFile.count}"
    puts "  Total PDF charts extracted: #{ContentMedia.pdf_charts.count}"
  end

  desc "Retry failed PDF extractions"
  task retry_failed: :environment do
    include GracefulShutdown

    failed = ContentSource.where(source_type: :pdf_document, extraction_status: 'failed')
      .where("error_count < ?", AppConstants.max_retry_count)
    puts "Found #{failed.count} retriable PDF documents"

    failed.find_each.with_index do |source, idx|
      break if should_stop?

      puts "[#{idx + 1}/#{failed.count}] Retrying #{source.source_url.truncate(60)}..."
      source.reset_crawl_for_retry!

      begin
        PdfExtractionService.new(source, verbose: true).extract!
        PdfHostingService.new(source, verbose: true).host!
        puts "  Result: success"
      rescue => e
        puts "  Result: #{e.message}"
      end
    end
  end

  desc "Summarize long PDF documents (>20k words)"
  task summarize_long: :environment do
    include GracefulShutdown

    long_docs = ContentSource.where(source_type: :pdf_document)
      .where(generated_summary: nil)
      .where("word_count > ?", 20_000)
    puts "Found #{long_docs.count} long PDF documents needing summarization"

    long_docs.find_each.with_index do |source, idx|
      break if should_stop?

      puts "[#{idx + 1}/#{long_docs.count}] Summarizing #{source.title&.truncate(40) || source.source_url.truncate(40)}..."
      puts "  Word count: #{source.word_count}"

      begin
        ContentSummarizer.new(source, verbose: true).summarize!
        puts "  Result: success (#{source.reload.generated_summary&.length || 0} chars)"
      rescue => e
        puts "  Result: #{e.message}"
      end
    end
  end

  desc "Extract PDF from URL"
  task :extract, [:url] => :environment do |t, args|
    unless args[:url]
      puts "Usage: rake pdf:extract[URL]"
      exit 1
    end

    url = args[:url]
    puts "Extracting PDF from: #{url}"

    # Rake tasks run outside HTTP context — Current.newsroom is nil. Default
    # to Garry's List for legacy CLI behavior; pass NEWSROOM_SLUG=root-access
    # to scope to a different newsroom.
    newsroom = if ENV["NEWSROOM_SLUG"].present?
      Newsroom.find_by!(slug: ENV["NEWSROOM_SLUG"])
    else
      Newsroom.default
    end

    # Find or create ContentSource
    source = ContentSource.find_by_url(url, newsroom: newsroom)
    if source
      puts "Found existing ContentSource ##{source.id}"
    else
      source = ContentSource.create!(
        source_url: url,
        newsroom: newsroom,
        source_type: :pdf_document,
        crawl_status: :crawl_pending
      )
      puts "Created ContentSource ##{source.id} in newsroom #{newsroom.slug}"
    end

    # Extract
    PdfExtractionService.new(source, verbose: true).extract!

    # Host
    PdfHostingService.new(source, verbose: true).host!

    puts "\nExtraction complete:"
    puts "  Pages: #{source.pdf_page_count}"
    puts "  Words: #{source.word_count}"
    puts "  Method: #{source.pdf_extraction_method}"
    puts "  Charts: #{source.content_media.pdf_charts.count}"
    puts "  Content preview: #{source.raw_content&.truncate(200)}"
  end

  desc "Host unhosted PDFs to S3"
  task host_unhosted: :environment do
    include GracefulShutdown

    unhosted = ContentSource.where(source_type: :pdf_document)
      .where(pdf_hosted_file_id: nil)
      .where(extraction_status: 'complete')
    puts "Found #{unhosted.count} unhosted PDF documents"

    unhosted.find_each.with_index do |source, idx|
      break if should_stop?

      puts "[#{idx + 1}/#{unhosted.count}] Hosting #{source.source_url.truncate(60)}..."

      begin
        PdfHostingService.new(source, verbose: true).host!
        puts "  Result: success"
      rescue => e
        puts "  Result: #{e.message}"
      end

      # Rate limit
      sleep 0.5
    end
  end
end
