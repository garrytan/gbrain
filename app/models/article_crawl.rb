class ArticleCrawl < ApplicationRecord
  # == Data Documentation ==
  # ArticleCrawl.
  #
  # == Status Lifecycle ==
  # pending | fetching | parsing | embedding | completed | failed | skipped
  #
  # == Key Columns ==
  # completed_at: datetime (nullable).
  # content_source_id: integer (nullable).
  # crawl_run_id: integer.
  # error_message: text (nullable).
  # started_at: datetime (nullable).
  # status: integer (nullable).
  # url: string.

  belongs_to :crawl_run
  belongs_to :content_source, optional: true

  enum :status, {
    pending: 0,
    fetching: 1,
    parsing: 2,
    embedding: 3,
    completed: 4,
    failed: 5,
    skipped: 6
  }

  scope :recent, -> { order(created_at: :desc) }

  def update_status!(new_status, error: nil)
    attrs = { status: new_status }
    attrs[:started_at] = Time.current if new_status == :fetching && started_at.nil?
    attrs[:completed_at] = Time.current if [:completed, :failed, :skipped].include?(new_status)
    attrs[:error_message] = error if error
    update!(attrs)
    broadcast_update
  end

  def broadcast_update
    broadcast_replace_to "crawl_run_#{crawl_run_id}",
      target: "article_crawl_#{id}",
      partial: "admin/article_crawls/row",
      locals: { article_crawl: self }
  end

  def duration
    return nil unless started_at
    (completed_at || Time.current) - started_at
  end
end
