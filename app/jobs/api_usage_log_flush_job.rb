class ApiUsageLogFlushJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "api-usage-log-flush"
  CRON_MONITOR_INTERVAL = 5 # minutes

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    # 1. Flush Redis buffer to PostgreSQL
    count = ApiUsageLog.flush!
    if count == :locked
      Rails.logger.info "[ApiUsageLogFlushJob] Skipped — another flush is running"
      return
    end
    Rails.logger.info "[ApiUsageLogFlushJob] Flushed #{count} entries to PostgreSQL"

    # 2. Update cached cost on posts that need it (batched — 2 queries, not 2N)
    post_ids = Post.where(cached_cost_cents: nil).pluck(:id)
    if post_ids.any?
      # Single query: sum cost per post via processing_runs → api_usage_logs correlation
      costs_by_post = ProcessingRun.where(post_id: post_ids)
        .where.not(job_id: nil)
        .joins("INNER JOIN api_usage_logs ON api_usage_logs.correlation_id = processing_runs.job_id")
        .group(:post_id)
        .sum("api_usage_logs.estimated_cost_cents")

      # Batch update: posts with costs get their sum, posts without get 0 (self-heal)
      # Group by cost value to minimize UPDATE queries
      post_ids.group_by { |id| costs_by_post[id] || 0 }.each do |cost, ids|
        Post.where(id: ids).update_all(cached_cost_cents: cost)
      end
      Rails.logger.info "[ApiUsageLogFlushJob] Updated cached cost on #{post_ids.size} posts"
    end

    # 3. Retention cleanup — delete records older than 90 days in batches
    deleted = ApiUsageLog.where("created_at < ?", 90.days.ago).in_batches(of: 5000).delete_all
    Rails.logger.info "[ApiUsageLogFlushJob] Deleted #{deleted} expired records (>90 days)" if deleted > 0
  end
end
