class Admin::ApiCostsController < Admin::BaseController
  def index
    @days = parse_days
    since = @days.days.ago

    @daily_by_model = ApiUsageLog.daily_cost_by_model(since: since)
    @daily_by_service = ApiUsageLog.daily_cost_by_service(since: since)
    @top_callers = ApiUsageLog.daily_cost_by_caller(since: since)
    @error_rates = ApiUsageLog.error_rate_by_service(since: since)
    @buffer_depth = ApiUsageLog.buffer_depth

    # Spend summaries
    @today_cost = ApiUsageLog.total_cost(since: Time.current.beginning_of_day)
    @week_cost = ApiUsageLog.total_cost(since: Time.current.beginning_of_week)
    @month_cost = ApiUsageLog.total_cost(since: Time.current.beginning_of_month)
    @period_cost = ApiUsageLog.total_cost(since: since)
    @period_calls = ApiUsageLog.where(created_at: since..).count

    # Build date-indexed tables for daily breakdown
    @dates = (since.to_date..Date.current).to_a.reverse
    @models = @daily_by_model.keys.map(&:last).uniq.sort
    @services = @daily_by_service.keys.map(&:last).uniq.sort
  end
end
