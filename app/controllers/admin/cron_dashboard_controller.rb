class Admin::CronDashboardController < Admin::BaseController
  include CronScheduleHelper

  def show
    @recurring_tasks = load_task_statuses
    @recent_logs = CronLog.where(started_at: 24.hours.ago..).order(started_at: :desc).limit(100)

    # Summary stats
    logs_24h = CronLog.where(started_at: 24.hours.ago..)
    @total_tasks = @recurring_tasks.size
    @runs_24h = logs_24h.count
    @successes_24h = logs_24h.successful.count
    @failures_24h = logs_24h.failed.count
    @running_24h = logs_24h.where(status: "running").count

    # Status filter
    @status_filter = params[:status]
    if @status_filter.present? && %w[success error running].include?(@status_filter)
      @recent_logs = @recent_logs.where(status: @status_filter)
    end
  end
end
