class NewsCrawlJob < ApplicationJob
  queue_as :default

  # Crawl news publications
  # Can be called with a specific publication_id or will crawl all active news publications
  def perform(publication_id = nil)
    Rails.logger.info "[NewsCrawlJob] Starting news crawl..."

    publications = if publication_id
      [Publication.find(publication_id)]
    else
      # Crawl all active publications with source_type "news"
      # OR publications that belong to organizations (inherit affinity)
      Publication.active.where(source_type: "news")
                       .or(Publication.active.where.not(organization_id: nil))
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
