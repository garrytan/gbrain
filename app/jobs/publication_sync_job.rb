class PublicationSyncJob < ApplicationJob
  include ProcessingRunnable
  include IngestLoggable
  include ArticleContentCleaner

  self.priority = Priority::Admin::Async

  def proctitle_description
    publication_id = arguments.first
    "PublicationSyncJob(Publication##{publication_id})"
  end

  # logger: optional lambda for stdout/file logging (passed from rake tasks)
  def perform(publication_id, logger: nil)
    publication = Publication.find(publication_id)
    return unless publication.ready_to_crawl?

    @log = logger  # nil is fine — log() method has default
    @job_id = job_id
    @current_step = "start"

    log.call "Starting sync for #{publication.name} (#{publication.slug})"
    log.call "  Root URL: #{publication.root_url}"
    log.call "  URL filter: #{publication.url_filter_pattern || 'none'}"
    ilog("Starting sync for #{publication.name} (#{publication.slug})", step: "start")

    # Start tracking (no single target - tracks multiple URLs)
    start_processing_run!

    crawl_run = publication.crawl_runs.create!(
      status: :discovering,
      started_at: Time.current
    )
    publication.update!(status: :crawling)

    begin
      # Step 1: Discover all URLs (1 credit)
      @current_step = "discover"
      log.call "  Step 1: Discovering URLs..."
      discover_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      all_urls = with_timing("Discover URLs for #{publication.name}", step: "discover") do
        with_outcome(:crawl, service_name: "firecrawl_discover") do
          FirecrawlService.discover_urls(
            publication.root_url,
            limit: 1000,
            url_filter: publication.url_filter_pattern
          )
        end
      end

      discover_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - discover_start) * 1000).round
      log.call "  Step 1: Discovered #{all_urls.count} URLs (#{discover_ms}ms)"

      # Step 2: Filter to only NEW URLs (saves credits!)
      # Publications are GL-scoped (Bay Area civic news outlets); pin dedup to GL.
      @current_step = "filter"
      new_urls = FirecrawlService.filter_new_urls(all_urls, newsroom: Newsroom.default)
      skipped_count = all_urls.count - new_urls.count

      log.call "  Step 2: #{new_urls.count} new, #{skipped_count} already exist"
      ilog("#{all_urls.count} discovered, #{new_urls.count} new, #{skipped_count} skipped", step: "filter")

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
        log.call "  Step 3: Scraping #{new_urls.count} new articles..."

        # Create ArticleCrawl records upfront and index for O(1) lookup
        new_urls.each do |url|
          crawl_run.article_crawls.create!(url: url, status: :pending)
        end
        @article_crawls_by_url = crawl_run.article_crawls.index_by(&:url)

        # Batch scrape for efficiency (or individual if < 10)
        if new_urls.count >= 10
          scrape_batch(publication, crawl_run, new_urls)
        else
          scrape_individually(publication, crawl_run, new_urls)
        end
      else
        log.call "  Step 3: No new articles to scrape"
      end

      crawl_run.mark_completed!
      @current_step = "complete"
      log.call "  Complete: #{all_urls.count} discovered, #{new_urls.count} new"
      ilog("Complete: #{all_urls.count} discovered, #{new_urls.count} new", step: "complete")
      complete_processing_run!(final_step: "complete: #{all_urls.count} discovered, #{new_urls.count} new")

    rescue => e
      Sentry.capture_exception(e, extra: { publication_id: publication.id, publication_name: publication.name })
      log.call "  FAILED: #{e.class} - #{e.message}"
      ilog("Failed: #{e.class} - #{e.message}", level: :error, step: "failed")
      crawl_run.mark_failed!(e.message)
      fail_processing_run!(error: e, final_step: "failed")
      raise
    end
  end

  private

  def log
    @log ||= ->(msg) { Rails.logger.info("[PublicationSyncJob] #{msg}") }
  end

  def scrape_batch(publication, crawl_run, urls)
    @current_step = "scrape"
    ilog("Batch scraping #{urls.count} URLs", step: "scrape")

    scraped = 0
    failed = 0
    on_error = ->(url, e) {
      failed += 1
      log.call "    [#{scraped + failed}/#{urls.count}] FAILED: #{url} — #{e.message}"
      article_crawl = @article_crawls_by_url[url]
      article_crawl&.update_status!(:failed, error: e.message)
      crawl_run.increment_processed!(:failed)
    }

    FirecrawlService.batch_scrape(urls, on_error: on_error) do |article_data|
      scraped += 1
      log.call "    [#{scraped + failed}/#{urls.count}] Scraped: #{article_data[:title]&.truncate(60)}"
      process_article(publication, crawl_run, article_data)
    end
    log.call "  Step 3 complete: #{scraped} scraped, #{failed} failed"
  end

  def scrape_individually(publication, crawl_run, urls)
    @current_step = "scrape"
    ilog("Individually scraping #{urls.count} URLs", step: "scrape")

    urls.each_with_index do |url, index|
      article_crawl = @article_crawls_by_url[url]
      article_crawl&.update_status!(:fetching)

      log.call "    [#{index + 1}/#{urls.count}] Scraping: #{url}"

      begin
        start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        article_data = FirecrawlService.scrape(url)
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)
        record_success(operation_type: :crawl, duration_ms: duration_ms, service_name: "firecrawl")

        log.call "    [#{index + 1}/#{urls.count}] Scraped: #{article_data[:title]&.truncate(60)} (#{duration_ms}ms)"
        process_article(publication, crawl_run, article_data)
      rescue => e
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1) rescue 0
        Sentry.capture_exception(e, level: :warning, extra: { url: url })
        log.call "    [#{index + 1}/#{urls.count}] FAILED: #{e.class} - #{e.message}"
        ilog("Failed to scrape #{url}: #{e.message}", level: :error, step: "scrape")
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

    article_crawl = @article_crawls_by_url&.[](url) || crawl_run.article_crawls.find_by(url: url)
    return unless article_crawl

    begin
      article_crawl.update_status!(:parsing)

      unless article_data[:content].present?
        raise "No content extracted"
      end

      # Guard: skip articles whose URL doesn't match the publication's domain.
      # Firecrawl discover can return outbound links (e.g., Rolling Stone linked from SF Standard).
      unless publication.owns_url?(url)
        log.call "      Skipping off-domain URL: #{url} (not #{publication.domain})"
        ilog("Skipping off-domain URL: #{url}", step: "process", level: :warn)
        article_crawl.update_status!(:failed, error: "Off-domain URL")
        crawl_run.increment_processed!(:failed)
        return
      end

      # Create content source with markdown from Firecrawl
      # Use find_or_create pattern for idempotent re-ingest.
      # Publications are GL-scoped; the dedup query and create both pin to GL.
      newsroom = Newsroom.default
      source = ContentSource
        .includes(:article_analysis)
        .find_by(source_url: ContentSource.canonicalize_url(url), newsroom_id: newsroom.id)
      if source
        # Update existing source with fresh content
        source.update!(
          publication: publication,
          organization: publication.organization,
          title: article_data[:title],
          author: article_data[:author] || publication.name,
          raw_content: article_data[:content],
          clean_content: clean_markdown_content(article_data[:content]),
          published_at: article_data[:published_at],
          metadata: article_data[:metadata]
        )
      else
        begin
          source = ContentSource.create!(
            newsroom: newsroom,
            publication: publication,
            organization: publication.organization,
            source_url: url,
            source_type: publication.source_type,
            title: article_data[:title],
            author: article_data[:author] || publication.name,
            raw_content: article_data[:content],
            clean_content: clean_markdown_content(article_data[:content]),
            published_at: article_data[:published_at],
            metadata: article_data[:metadata]
          )
        rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique
          # Race condition - another worker created it, find and use existing
          source = ContentSource.find_by!(
            source_url: ContentSource.canonicalize_url(url),
            newsroom_id: newsroom.id
          )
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
          log.call "      Affinity scoring failed: #{e.message}"
        end
      end

      # Queue bias/commentary analysis (skip if already completed)
      unless source.article_analysis&.status == "completed"
        ArticleBiasAnalysisJob.perform_later(source.id)
        log.call "      Queued bias analysis"
      end

      article_crawl.update_status!(:completed)
      crawl_run.increment_processed!(:success)

      ilog("Processed: #{article_data[:title]}", step: "process")

    rescue => e
      Sentry.capture_exception(e, level: :warning, extra: { url: url })
      log.call "      Process failed: #{e.class} - #{e.message}"
      ilog("Failed to process #{url}: #{e.message}", level: :error, step: "process")
      article_crawl.update_status!(:failed, error: e.message)
      crawl_run.increment_processed!(:failed)
    end
  end
end
