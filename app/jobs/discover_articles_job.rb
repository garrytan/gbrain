# frozen_string_literal: true

# Background job for article discovery via Exa + Perplexity (parallel search).
# Perplexity results are enriched via FirecrawlService for real titles/authors.
# Stores results in writing_voices.discovery_results for polling.
class DiscoverArticlesJob < ApplicationJob
  self.priority = Priority::Admin::Async

  limits_concurrency to: 1, key: ->(voice_id, _source) { "discover_#{voice_id}" }

  def perform(voice_id, source)
    voice = WritingVoice.find(voice_id)
    voice.update!(discovery_status: "searching")

    service = WriterArticleDiscoveryService.new(voice)

    status_callback = lambda do |status|
      voice.update!(discovery_status: status)
    rescue => e
      Rails.logger.warn "[DiscoverArticlesJob] Status update failed (#{status}): #{e.message}"
    end

    results = case source
    when "all"
      service.search_all(on_status: status_callback)
    when "perplexity"
      service.search_perplexity_enriched
    else
      service.search_exa
    end

    voice.update!(discovery_status: "complete", discovery_results: results)
    Rails.logger.info "[DiscoverArticlesJob] #{source} for WritingVoice##{voice_id}: #{results.length} results"
  rescue => e
    voice&.update!(discovery_status: "failed", discovery_results: { error: e.message })
    Rails.logger.error "[DiscoverArticlesJob] Failed Voice##{voice_id}: #{e.class} #{e.message}\n#{e.backtrace&.first(5)&.join("\n")}"
  end

  def proctitle_description
    "DiscoverArticlesJob(WritingVoice##{arguments.first}, #{arguments.second})"
  end
end
