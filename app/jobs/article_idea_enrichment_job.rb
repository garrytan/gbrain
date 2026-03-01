# Pre-computes source clusters for an ArticleIdea using Exa search.
#
# Runs on :default queue to avoid competing with post generation on :high.
# Called when a member submits an idea; results appear in admin inbox.
#
# Status lifecycle on ArticleIdea:
#   pending → enriching → enriched | failed
#
class ArticleIdeaEnrichmentJob < ApplicationJob
  queue_as :default

  def perform(article_idea_id)
    idea = ArticleIdea.find(article_idea_id)

    # Guard: skip if status changed (e.g., admin already skipped it)
    unless idea.enriching?
      Rails.logger.info("[ArticleIdeaEnrichmentJob] Skipping idea ##{idea.id} — status is #{idea.status}, not enriching")
      return
    end

    result = PostSourceFinderService.search_and_cluster(query: idea.body)

    idea.update!(
      status: "enriched",
      enrichment_data: result
    )
  rescue ExaService::Error, ExaService::RateLimitError, ExaService::ApiKeyMissingError,
         Anthropic::Errors::APIError => e
    Rails.logger.error("[ArticleIdeaEnrichmentJob] Failed for idea ##{article_idea_id}: #{e.class}: #{e.message}")
    Rails.logger.error(e.backtrace.first(5).join("\n"))

    Sentry.capture_exception(e, extra: { article_idea_id: article_idea_id })

    idea&.update!(status: "failed") if idea&.enriching?
  end
end
