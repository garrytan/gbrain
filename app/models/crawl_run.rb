class CrawlRun < ApplicationRecord
  # == Data Documentation ==
  # CrawlRun.
  #
  # == Status Lifecycle ==
  # pending → discovering → crawling → completed | failed
  #
  # == Key Columns ==
  # completed_at: datetime (nullable).
  # error_message: text (nullable).
  # failed_articles: integer (nullable).
  # metadata: jsonb (nullable).
  # processed_articles: integer (nullable).
  # publication_id: integer.
  # skipped_articles: integer (nullable).
  # started_at: datetime (nullable).
  # status: integer (nullable).
  # successful_articles: integer (nullable).
  # total_articles: integer (nullable).

  belongs_to :publication
  has_many :article_crawls, dependent: :destroy

  enum :status, {
    pending: 0,
    discovering: 1,   # finding article URLs
    crawling: 2,      # processing articles
    completed: 3,
    failed: 4
  }

  scope :running, -> { where(status: [:pending, :discovering, :crawling]) }
  scope :recent, -> { order(created_at: :desc).limit(10) }

  def progress_percentage
    return 0 if total_articles.to_i.zero?
    ((processed_articles.to_f / total_articles) * 100).round
  end

  def duration
    return nil unless started_at
    (completed_at || Time.current) - started_at
  end

  def duration_formatted
    return nil unless duration
    minutes = (duration / 60).floor
    seconds = (duration % 60).round
    "#{minutes}m #{seconds}s"
  end

  def increment_processed!(result)
    with_lock do
      case result
      when :success then increment!(:successful_articles)
      when :failed then increment!(:failed_articles)
      when :skipped then increment!(:skipped_articles)
      end
      increment!(:processed_articles)
    end
    broadcast_progress
  end

  def broadcast_progress
    broadcast_replace_to "crawl_run_#{id}",
      target: "crawl_run_#{id}_progress",
      partial: "admin/crawl_runs/progress",
      locals: { crawl_run: self }
  end

  def mark_completed!
    update!(status: :completed, completed_at: Time.current)
    publication.update!(
      status: :completed,
      last_crawled_at: Time.current,
      article_count: publication.content_sources.count
    )
  end

  def mark_failed!(error_message)
    update!(status: :failed, error_message: error_message, completed_at: Time.current)
    publication.update!(status: :failed, last_error: error_message)
  end
end
