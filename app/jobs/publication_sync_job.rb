class PublicationSyncJob < ApplicationJob
  include ProcessingRunnable

  queue_as :low

  def proctitle_description
    publication_id = arguments.first
    "PublicationSyncJob(Publication##{publication_id})"
  end

  def perform(publication_id)
    publication = Publication.find(publication_id)
    return unless publication.ready_to_crawl?

    # Start tracking (no single target - tracks multiple URLs)
    start_processing_run!

    crawl_run = publication.crawl_runs.create!(
      status: :discovering,
      started_at: Time.current
    )
    publication.update!(status: :crawling)

    begin
      # Step 1: Discover all URLs (1 credit)
      Rails.logger.info "[PublicationSyncJob] Discovering URLs for #{publication.name}..."
      all_urls = with_outcome(:crawl, service_name: "firecrawl_discover") do
        FirecrawlService.discover_urls(
          publication.root_url,
          limit: 1000,
          url_filter: publication.url_filter_pattern
        )
      end

      # Step 2: Filter to only NEW URLs (saves credits!)
      new_urls = FirecrawlService.filter_new_urls(all_urls)
      skipped_count = all_urls.count - new_urls.count

      Rails.logger.info "[PublicationSyncJob] Found #{all_urls.count} URLs, #{new_urls.count} new, #{skipped_count} skipped"

      crawl_run.update!(
        status: :crawling,
        total_articles: new_urls.count,
        skipped_articles: skipped_count,
        metadata: {
          discovered_urls: all_urls.count,
          new_urls: new_urls.count,
          skipped_existing: skipped_count
        }
      )
      crawl_run.broadcast_progress

      # Step 3: Scrape only new URLs
      if new_urls.any?
        # Create ArticleCrawl records upfront
        new_urls.each do |url|
          crawl_run.article_crawls.create!(url: url, status: :pending)
        end

        # Batch scrape for efficiency (or individual if < 10)
        if new_urls.count >= 10
          scrape_batch(publication, crawl_run, new_urls)
        else
          scrape_individually(publication, crawl_run, new_urls)
        end
      end

      crawl_run.mark_completed!
      Rails.logger.info "[PublicationSyncJob] Completed sync for #{publication.name}"
      complete_processing_run!(final_step: "complete: #{all_urls.count} discovered, #{new_urls.count} new")

    rescue => e
      Sentry.capture_exception(e, extra: { publication_id: publication.id, publication_name: publication.name })
      Rails.logger.error "[PublicationSyncJob] Failed for #{publication.name}: #{e.message}"
      crawl_run.mark_failed!(e.message)
      fail_processing_run!(error: e, final_step: "failed")
      raise
    end
  end

  private

  def scrape_batch(publication, crawl_run, urls)
    Rails.logger.info "[PublicationSyncJob] Batch scraping #{urls.count} URLs..."

    FirecrawlService.batch_scrape(urls) do |article_data|
      process_article(publication, crawl_run, article_data)
    end
  end

  def scrape_individually(publication, crawl_run, urls)
    Rails.logger.info "[PublicationSyncJob] Individually scraping #{urls.count} URLs..."

    urls.each_with_index do |url, index|
      article_crawl = crawl_run.article_crawls.find_by(url: url)
      article_crawl&.update_status!(:fetching)

      begin
        start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        article_data = FirecrawlService.scrape(url)
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
        record_success(operation_type: :crawl, duration_ms: duration_ms, service_name: "firecrawl")
        process_article(publication, crawl_run, article_data)
      rescue => e
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1) rescue 0
        Sentry.capture_exception(e, level: :warning, extra: { url: url })
        Rails.logger.error "[PublicationSyncJob] Failed to scrape #{url}: #{e.message}"
        article_crawl&.update_status!(:failed, error: e.message)
        crawl_run.increment_processed!(:failed)
        record_failure(operation_type: :crawl, error: e, duration_ms: duration_ms, service_name: "firecrawl")
      end

      # Small delay between individual scrapes (not needed for batch)
      sleep 0.5 if index < urls.count - 1
    end
  end

  def process_article(publication, crawl_run, article_data)
    url = article_data[:url]
    return unless url.present?

    article_crawl = crawl_run.article_crawls.find_by(url: url)
    return unless article_crawl

    begin
      article_crawl.update_status!(:parsing)

      unless article_data[:content].present?
        raise "No content extracted"
      end

      # Create content source with markdown from Firecrawl
      # Use find_or_create pattern for idempotent re-ingest
      source = ContentSource.find_by(source_url: url)
      if source
        # Update existing source with fresh content
        source.update!(
          publication: publication,
          organization: publication.organization,
          title: article_data[:title],
          author: article_data[:author] || publication.name,
          raw_content: article_data[:content],
          published_at: article_data[:published_at],
          metadata: article_data[:metadata]
        )
      else
        begin
          source = ContentSource.create!(
            publication: publication,
            organization: publication.organization,
            source_url: url,
            source_type: publication.source_type,
            title: article_data[:title],
            author: article_data[:author] || publication.name,
            raw_content: article_data[:content],
            published_at: article_data[:published_at],
            metadata: article_data[:metadata]
          )
        rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique
          # Race condition - another worker created it, find and use existing
          source = ContentSource.find_by!(source_url: url)
        end
      end

      article_crawl.update!(content_source: source)
      article_crawl.update_status!(:embedding)

      # Embed into RAG (chunks the markdown)
      ContentIngestionService.new(source).ingest

      # Score content for affinity if it has an organization
      if source.effective_organization.present?
        begin
          AffinityScoreAgent.new(source).score!
        rescue => e
          Sentry.capture_exception(e, level: :warning, extra: { url: url, source_id: source.id })
          Rails.logger.warn "[PublicationSyncJob] Failed to score #{url}: #{e.message}"
        end
      end

      article_crawl.update_status!(:completed)
      crawl_run.increment_processed!(:success)

      Rails.logger.info "[PublicationSyncJob] Processed: #{article_data[:title]}"

    rescue => e
      Sentry.capture_exception(e, level: :warning, extra: { url: url })
      Rails.logger.error "[PublicationSyncJob] Failed to process #{url}: #{e.message}"
      article_crawl.update_status!(:failed, error: e.message)
      crawl_run.increment_processed!(:failed)
    end
  end
end
