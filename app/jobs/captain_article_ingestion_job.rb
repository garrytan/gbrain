# Background job to persist Captain-fetched articles as ContentSources and
# ingest them into RAG (chunking + embedding). Enqueued by NewsArticleTool
# when a user fetches a full article in chat.
#
# Idempotent: safe to enqueue multiple times for the same URL.
# Upgrades existing URL-only records (paywall_blocked) with full content.
#
class CaptainArticleIngestionJob < ApplicationJob
  self.priority = Priority::Admin::Async

  def perform(url:, newsroom_id: nil, title: nil, author: nil, content: nil, metadata: {})
    newsroom = newsroom_id ? Newsroom.find(newsroom_id) : Newsroom.default
    source = ContentSource.find_by_url(url, newsroom: newsroom)

    if source
      # Already has content — nothing to do
      return if source.raw_content.present?

      # Upgrade URL-only record with full content
      return unless content.present?

      source.update!(
        title: title || source.title,
        author: author || source.author,
        raw_content: content,
        clean_content: ArticleContentCleanerService.clean(content),
        word_count: content.split(/\s+/).count,
        crawl_status: :crawl_complete,
        last_fetched_at: Time.current,
        metadata: (source.metadata || {}).merge(metadata)
      )
    else
      # Create new source
      return unless content.present?

      source = ContentSource.create!(
        source_url: url,
        newsroom: newsroom,
        source_type: :article,
        title: title,
        author: author,
        raw_content: content,
        clean_content: ArticleContentCleanerService.clean(content),
        word_count: content.split(/\s+/).count,
        crawl_status: :crawl_complete,
        last_fetched_at: Time.current,
        metadata: metadata
      )
    end

    ContentIngestionService.new(source).ingest
  rescue ActiveRecord::RecordNotUnique
    # Race condition with another job — safe to ignore
  end
end
