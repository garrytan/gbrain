class NewsCrawlJob < ApplicationJob
  queue_as :low

  # Crawl news publications
  # Can be called with a specific publication_id or will crawl all active news publications
  def perform(publication_id = nil)
    # Sentry Cron check-in (only for scheduled runs without a specific publication)
    checkin_id = if publication_id.nil?
      Sentry.capture_check_in("news-crawl", :in_progress, monitor_config: Sentry::Cron::MonitorConfig.from_interval(6, :hour))
    end

    Rails.logger.info "[NewsCrawlJob] Starting news crawl..."

    publications = if publication_id
      [Publication.find(publication_id)]
    else
      # Crawl all active publications with source_type "article"
      # OR publications that belong to organizations (inherit affinity)
      Publication.active.where(source_type: "article")
                       .or(Publication.active.where.not(organization_id: nil))
    end

    if publications.empty?
      Rails.logger.info "[NewsCrawlJob] No news publications to crawl"
      Sentry.capture_check_in("news-crawl", :ok, check_in_id: checkin_id) if checkin_id
      return
    end

    Rails.logger.info "[NewsCrawlJob] Found #{publications.count} publications to crawl"

    publications.each do |pub|
      Rails.logger.info "[NewsCrawlJob] Queueing sync for #{pub.name}..."
      PublicationSyncJob.perform_later(pub.id)
    end

    Rails.logger.info "[NewsCrawlJob] Queued all news publication sync jobs"
    Sentry.capture_check_in("news-crawl", :ok, check_in_id: checkin_id) if checkin_id
  rescue => e
    Sentry.capture_check_in("news-crawl", :error, check_in_id: checkin_id) if checkin_id
    raise
  end
end
