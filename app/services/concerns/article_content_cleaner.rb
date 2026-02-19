# Thin delegator to ArticleContentCleanerService.
# Keeps backward compatibility for callers that `include ArticleContentCleaner`.
#
# Used by:
#   - ContentMediaProcessor (primary extraction pipeline)
#   - PostPromptBuilder (fallback when clean_content missing)
#   - UrlContentFetcher
#   - PublicationSyncJob
#   - news_bias.rake tasks
module ArticleContentCleaner
  extend ActiveSupport::Concern

  def clean_markdown_content(raw_text)
    ArticleContentCleanerService.clean(raw_text)
  end
end
