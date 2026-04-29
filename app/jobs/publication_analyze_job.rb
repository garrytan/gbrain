class PublicationAnalyzeJob < ApplicationJob
  self.priority = Priority::Admin::Async

  def perform(publication_id)
    publication = Publication.find(publication_id)
    publication.update!(status: :analyzing)

    begin
      Rails.logger.info "[PublicationAnalyzeJob] Analyzing #{publication.name}..."

      # Use Map endpoint to discover all URLs (1 credit)
      all_urls = FirecrawlService.discover_urls(
        publication.root_url,
        limit: 100,
        url_filter: publication.url_filter_pattern
      )

      # Check how many already exist (Publications are GL-scoped)
      existing_count = ContentSource
        .where(source_url: all_urls, newsroom_id: Newsroom.default.id)
        .count
      new_count = all_urls.count - existing_count

      publication.update!(
        last_analyzed_at: Time.current,
        crawl_notes: {
          url_filter: publication.url_filter_pattern,
          sample_urls: all_urls.first(10),
          total_discovered: all_urls.count,
          existing_count: existing_count,
          new_count: new_count,
          analyzed_with: "firecrawl_map"
        },
        status: :idle
      )

      Rails.logger.info "[PublicationAnalyzeJob] Found #{all_urls.count} URLs (#{new_count} new) for #{publication.name}"

    rescue => e
      Rails.logger.error "[PublicationAnalyzeJob] Failed for #{publication.name}: #{e.message}"
      publication.update!(status: :failed, last_error: e.message)
      raise
    end
  end
end
