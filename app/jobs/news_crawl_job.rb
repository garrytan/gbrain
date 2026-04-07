class NewsCrawlJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "news-crawl"
  CRON_MONITOR_INTERVAL = 420  # every 6 hours (7h buffer)

  # Crawl news publications.
  # Called with no args from cron (tracks via CronRunnable).
  # Called with publication_id for ad-hoc single-publication crawls (no tracking).
  def perform(publication_id = nil)
    if publication_id
      crawl_publications(publication_id)
    else
      perform_with_cron_tracking
    end
  end

  def perform_cron
    crawl_publications(nil)
  end

  private

  def crawl_publications(publication_id)
    Rails.logger.info "[NewsCrawlJob] Starting news crawl..."

    publications = if publication_id
      [Publication.find(publication_id)]
    else
      # Only crawl publications with firecrawl scraper type
      # Skip: api (paywalled, OpenClaw), internal (our own blog), nil
      Publication.active.where(scraper_type: "firecrawl")
    end

    if publications.empty?
      Rails.logger.info "[NewsCrawlJob] No news publications to crawl"
      return
    end

    Rails.logger.info "[NewsCrawlJob] Found #{publications.count} publications to crawl"

    publications.each do |pub|
      Rails.logger.info "[NewsCrawlJob] Queueing sync for #{pub.name}..."
      PublicationSyncJob.perform_later(pub.id)
    end

    Rails.logger.info "[NewsCrawlJob] Queued all news publication sync jobs"
  end
end
