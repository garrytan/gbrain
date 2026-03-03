require "test_helper"

class CaptainApiLogTest < ActiveSupport::TestCase
  setup do
    # Create a spread of test logs
    @search_hit = CaptainApiLog.create!(
      endpoint: "search", dataset: "washpost", query: "housing crisis",
      caller_name: "fact_check", caller_context: "post_123",
      result_count: 5, response_time_ms: 200, cache_hit: false
    )
    @search_miss = CaptainApiLog.create!(
      endpoint: "search", dataset: "nytimes", query: "very obscure topic",
      caller_name: "post_research", caller_context: "bundle_456",
      result_count: 0, response_time_ms: 150, cache_hit: false
    )
    @cached = CaptainApiLog.create!(
      endpoint: "search", dataset: "washpost", query: "housing crisis",
      caller_name: "fact_check", caller_context: "post_789",
      result_count: 5, response_time_ms: 2, cache_hit: true
    )
    @fetch = CaptainApiLog.create!(
      endpoint: "fetch_article", dataset: "sfstandard",
      url: "https://sfstandard.com/article", caller_name: "url_fetcher",
      result_count: 1, response_time_ms: 300, cache_hit: false
    )
    @error_log = CaptainApiLog.create!(
      endpoint: "search", dataset: "nytimes", query: "failing query",
      caller_name: "news_scan", error: true, error_message: "timeout",
      result_count: nil, response_time_ms: 30_000, cache_hit: false
    )
  end

  # --- Validations ---

  test "requires endpoint" do
    log = CaptainApiLog.new(dataset: "washpost", caller_name: "test")
    refute log.valid?
    assert_includes log.errors[:endpoint], "can't be blank"
  end

  test "requires valid endpoint" do
    log = CaptainApiLog.new(endpoint: "invalid", dataset: "washpost", caller_name: "test")
    refute log.valid?
    assert_includes log.errors[:endpoint], "is not included in the list"
  end

  test "requires dataset" do
    log = CaptainApiLog.new(endpoint: "search", caller_name: "test")
    refute log.valid?
    assert_includes log.errors[:dataset], "can't be blank"
  end

  test "requires caller_name" do
    log = CaptainApiLog.new(endpoint: "search", dataset: "washpost")
    refute log.valid?
    assert_includes log.errors[:caller_name], "can't be blank"
  end

  test "valid search log" do
    log = CaptainApiLog.new(
      endpoint: "search", dataset: "washpost", query: "test",
      caller_name: "fact_check"
    )
    assert log.valid?
  end

  test "valid fetch_article log" do
    log = CaptainApiLog.new(
      endpoint: "fetch_article", dataset: "nytimes",
      url: "https://nytimes.com/article", caller_name: "url_fetcher"
    )
    assert log.valid?
  end

  # --- Type filter scopes ---

  test "searches scope returns only search logs" do
    results = CaptainApiLog.searches
    assert results.all? { |l| l.endpoint == "search" }
    refute_includes results, @fetch
  end

  test "fetches scope returns only fetch_article logs" do
    results = CaptainApiLog.fetches
    assert_equal [@fetch], results.to_a
  end

  test "errors scope returns only error logs" do
    results = CaptainApiLog.errors
    assert_equal [@error_log], results.to_a
  end

  test "cache_hits scope returns only cached logs" do
    results = CaptainApiLog.cache_hits
    assert_equal [@cached], results.to_a
  end

  test "zero_results scope returns searches with 0 results" do
    results = CaptainApiLog.zero_results
    assert_equal [@search_miss], results.to_a
  end

  test "api_calls scope excludes cache hits" do
    results = CaptainApiLog.api_calls
    refute_includes results, @cached
    assert_includes results, @search_hit
    assert_includes results, @fetch
  end

  # --- Caller/dataset filter scopes ---

  test "by_caller filters by caller_name" do
    results = CaptainApiLog.by_caller("fact_check")
    assert results.all? { |l| l.caller_name == "fact_check" }
    assert_equal 2, results.count
  end

  test "by_dataset filters by dataset" do
    results = CaptainApiLog.by_dataset("nytimes")
    assert results.all? { |l| l.dataset == "nytimes" }
    assert_equal 2, results.count
  end

  # --- Time range scopes ---

  test "today scope includes logs created today" do
    results = CaptainApiLog.today
    assert_equal 5, results.count
  end

  test "this_week scope includes logs created this week" do
    results = CaptainApiLog.this_week
    assert_equal 5, results.count
  end

  test "this_month scope includes logs created this month" do
    results = CaptainApiLog.this_month
    assert_equal 5, results.count
  end

  test "since scope filters by start time" do
    results = CaptainApiLog.since(1.hour.ago)
    assert_equal 5, results.count

    results = CaptainApiLog.since(1.hour.from_now)
    assert_equal 0, results.count
  end

  # --- usage_stats ---

  test "usage_stats returns aggregated counts" do
    stats = CaptainApiLog.usage_stats(since: 1.day.ago)

    assert_equal 5, stats[:total]
    assert_equal 4, stats[:api_calls]      # excludes cache_hit
    assert_equal 1, stats[:cache_hits]
    assert_equal 1, stats[:errors]
    assert_equal 1, stats[:zero_results]
    assert_includes stats[:by_caller], "fact_check"
    assert_includes stats[:by_dataset], "washpost"
    assert stats[:daily].is_a?(Hash)
  end

  # --- budget_status ---

  test "budget_status returns usage and projections" do
    status = CaptainApiLog.budget_status(budget: 15_000)

    assert_equal 15_000, status[:budget]
    assert_equal 4, status[:used]  # 4 non-cached api calls
    assert status[:remaining] > 0
    assert status[:daily_rate] > 0
    assert status[:projected] >= 0
    assert [true, false].include?(status[:on_track])
  end

  test "budget_status defaults to AppConstants budget" do
    status = CaptainApiLog.budget_status
    assert_equal 15_000, status[:budget]
  end

  # --- hit_rate_by_dataset ---

  test "hit_rate_by_dataset returns per-dataset stats" do
    rates = CaptainApiLog.hit_rate_by_dataset(since: 1.day.ago)

    washpost_rate = rates.find { |r| r[:dataset] == "washpost" }
    assert_not_nil washpost_rate
    assert_equal 2, washpost_rate[:total]   # search_hit + cached
    assert_equal 0, washpost_rate[:zero_results]
    assert_equal 100.0, washpost_rate[:hit_rate]

    nytimes_rate = rates.find { |r| r[:dataset] == "nytimes" }
    assert_not_nil nytimes_rate
    assert_equal 2, nytimes_rate[:total]   # search_miss + error_log
    assert_equal 1, nytimes_rate[:zero_results]
    assert_equal 50.0, nytimes_rate[:hit_rate]
  end

  # --- within_daily_limit? ---

  test "within_daily_limit? returns true when under limit" do
    Rails.cache.delete("captain/daily_limit_check")
    assert CaptainApiLog.within_daily_limit?
  end

  test "within_daily_limit? returns false when over limit" do
    Rails.cache.delete("captain/daily_limit_check")
    # Create enough logs to exceed a low limit
    AppConstants.stubs(:captain).returns({ global_daily_limit: 2 })
    refute CaptainApiLog.within_daily_limit?
  end

  test "within_daily_limit? caches the result" do
    Rails.cache.delete("captain/daily_limit_check")
    CaptainApiLog.within_daily_limit?

    # Even if we add more logs, cached result stays
    10.times do
      CaptainApiLog.create!(
        endpoint: "search", dataset: "washpost", query: "flood",
        caller_name: "test", cache_hit: false
      )
    end

    # Still returns cached value (true) without re-querying
    assert CaptainApiLog.within_daily_limit?
  end

  test "clear_daily_limit_cache! clears the cache" do
    Rails.cache.delete("captain/daily_limit_check")
    CaptainApiLog.within_daily_limit?  # populate cache

    CaptainApiLog.clear_daily_limit_cache!

    # Cache should be cleared — next call re-queries
    assert_nil Rails.cache.read("captain/daily_limit_check")
  end
end
