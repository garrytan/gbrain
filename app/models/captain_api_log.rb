class CaptainApiLog < ApplicationRecord
  # == Data Documentation ==
  # Captain API call log. Tracks queries, results, and timing for RAG performance analysis.
  #
  # == Key Columns ==
  # endpoint: string.
  # dataset: string.
  # query: text (nullable).
  # url: string (nullable).
  # caller_name: string.
  # caller_context: string (nullable).
  # result_count: integer (nullable).
  # response_time_ms: integer (nullable).
  # cache_hit: boolean.
  # error: boolean.
  # error_message: string (nullable).
  # metadata: jsonb (nullable).

  # Scopes — time ranges
  scope :this_month, -> { where(created_at: Time.current.beginning_of_month..) }
  scope :this_week, -> { where(created_at: Time.current.beginning_of_week..) }
  scope :today, -> { where(created_at: Time.current.beginning_of_day..) }
  scope :since, ->(time) { where(created_at: time..) }

  # Scopes — type filters
  scope :searches, -> { where(endpoint: %w[search batch_search]) }
  scope :fetches, -> { where(endpoint: "fetch_article") }
  scope :errors, -> { where(error: true) }
  scope :cache_hits, -> { where(cache_hit: true) }
  scope :zero_results, -> { searches.where(result_count: 0) }
  scope :api_calls, -> { where(cache_hit: false) }  # actual API calls (not cached)

  # Scopes — caller filters
  scope :by_caller, ->(name) { where(caller_name: name) }
  scope :by_dataset, ->(dataset) { where(dataset: dataset) }

  validates :endpoint, presence: true, inclusion: { in: %w[search fetch_article batch_search] }
  validates :dataset, presence: true
  validates :caller_name, presence: true

  # Aggregated usage stats for a time period.
  # Returns Hash with counts by caller, dataset, and daily breakdown.
  def self.usage_stats(since: Time.current.beginning_of_month)
    logs = where(created_at: since..)

    {
      total: logs.count,
      api_calls: logs.api_calls.count,
      cache_hits: logs.cache_hits.count,
      errors: logs.errors.count,
      zero_results: logs.zero_results.count,
      by_caller: logs.group(:caller_name).count,
      by_dataset: logs.group(:dataset).count,
      daily: logs.group_by_day(:created_at).count
    }
  end

  # Budget tracking. Returns hash with usage/remaining/projections.
  def self.budget_status(budget: nil)
    budget ||= AppConstants.captain[:monthly_budget] || 15_000
    month_start = Time.current.beginning_of_month
    used = this_month.api_calls.count
    days_elapsed = [(Time.current.to_date - month_start.to_date).to_i, 1].max
    days_in_month = Time.current.end_of_month.day
    daily_rate = (used.to_f / days_elapsed).round(1)
    projected = (daily_rate * days_in_month).round(0)

    {
      budget: budget,
      used: used,
      remaining: [budget - used, 0].max,
      daily_rate: daily_rate,
      projected: projected,
      on_track: projected <= budget,
      days_elapsed: days_elapsed,
      days_in_month: days_in_month
    }
  end

  # Per-dataset hit rate stats.
  # Returns Array of Hashes: { dataset:, total:, zero_results:, hit_rate: }
  def self.hit_rate_by_dataset(since: Time.current.beginning_of_month)
    logs = where(created_at: since..).searches

    totals = logs.group(:dataset).count
    zeros = logs.zero_results.group(:dataset).count

    totals.map do |dataset, total|
      zero = zeros[dataset] || 0
      {
        dataset: dataset,
        total: total,
        zero_results: zero,
        hit_rate: total > 0 ? ((total - zero).to_f / total * 100).round(1) : 0.0
      }
    end.sort_by { |h| -h[:total] }
  end

  # Check if we're within the daily API call limit.
  # Cached for 5 minutes to avoid DB COUNT on every API call.
  def self.within_daily_limit?
    limit = AppConstants.captain[:global_daily_limit] || 500
    Rails.cache.fetch("captain/daily_limit_check", expires_in: 5.minutes) do
      today.api_calls.count < limit
    end
  rescue ActiveRecord::StatementInvalid => e
    # Table may not exist yet during deploy window (migration pending).
    Rails.logger.warn("[CaptainApiLog] within_daily_limit? table missing: #{e.message}")
    true
  end

  # Clear the daily limit cache (call after manual adjustments).
  def self.clear_daily_limit_cache!
    Rails.cache.delete("captain/daily_limit_check")
  end

  private

  # group_by_day helper for daily breakdown
  def self.group_by_day(column)
    group("DATE(#{column})")
  end
end
