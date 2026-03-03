class Admin::CaptainController < Admin::BaseController
  def show
    @budget = CaptainApiLog.budget_status
    @stats = CaptainApiLog.usage_stats(since: filter_since)
    @hit_rates = CaptainApiLog.hit_rate_by_dataset(since: filter_since)

    # Filterable log table
    logs = CaptainApiLog.order(created_at: :desc)
    logs = logs.by_caller(params[:caller]) if params[:caller].present?
    logs = logs.by_dataset(params[:dataset]) if params[:dataset].present?
    logs = logs.zero_results if params[:zero_results] == "1"
    logs = logs.errors if params[:errors] == "1"
    logs = logs.since(filter_since)

    @pagy, @logs = pagy(logs, limit: 50)
  end

  def test_query
    # Rate limit: max 20 playground queries per admin per hour
    rate_key = "captain_playground/admin/#{current_user.id}/#{Time.current.strftime('%Y%m%d%H')}"
    max_per_hour = AppConstants.captain[:playground_rate_limit_per_hour] || 20
    current_count = Rails.cache.increment(rate_key, 1, expires_in: 1.hour) || 1

    if current_count > max_per_hour
      render json: { error: "Rate limit reached (#{max_per_hour} per hour). Try again later." }, status: :too_many_requests
      return
    end

    query = params[:query].to_s.strip
    if query.blank?
      render json: { error: "Query is required." }, status: :unprocessable_entity
      return
    end

    datasets = params[:datasets].present? ? Array(params[:datasets]) : nil
    optimize = params[:optimize] == "1" || params[:optimize] == "true"

    original_query = query
    optimized_query = optimize ? CaptainQueryOptimizer.optimize(query) : query

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    result = CaptainService.search_all(
      optimized_query,
      limit_per_dataset: 3,
      datasets: datasets,
      caller_name: "admin_playground",
      caller_context: "admin_#{current_user.id}"
    )
    elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

    render json: {
      original_query: original_query,
      optimized_query: optimize ? optimized_query : nil,
      results: result[:results],
      errors: result[:errors],
      result_count: result[:results].size,
      response_time_ms: elapsed_ms,
      datasets_searched: datasets || CaptainService::DATASETS.values
    }
  rescue CaptainService::Error => e
    render json: { error: e.message }, status: :service_unavailable
  end

  private

  def filter_since
    case params[:period]
    when "today" then Time.current.beginning_of_day
    when "week" then Time.current.beginning_of_week
    else Time.current.beginning_of_month
    end
  end
end
