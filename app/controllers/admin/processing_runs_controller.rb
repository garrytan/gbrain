class Admin::ProcessingRunsController < Admin::BaseController
  def index
    runs = ProcessingRun.includes(:x_post, :content_bundle)
                        .order(started_at: :desc)

    # Filter by status
    if params[:status].present?
      runs = runs.where(status: params[:status])
    end

    # Filter by time range
    case params[:range]
    when "1h" then runs = runs.where("started_at > ?", 1.hour.ago)
    when "24h" then runs = runs.where("started_at > ?", 24.hours.ago)
    when "7d" then runs = runs.where("started_at > ?", 7.days.ago)
    else
      runs = runs.where("started_at > ?", 24.hours.ago) # default to 24h
    end

    @page = (params[:page] || 1).to_i
    @per_page = 50
    @total_count = runs.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @processing_runs = runs.offset((@page - 1) * @per_page).limit(@per_page)

    # Stats for sidebar
    @status_counts = ProcessingRun.where("started_at > ?", 24.hours.ago).group(:status).count
    @total_24h = @status_counts.values.sum
    @success_rate = @total_24h.positive? ? ((@status_counts["complete"] || 0).to_f / @total_24h * 100).round(1) : 0
  end

  def show
    @processing_run = ProcessingRun.includes(:x_post, :content_bundle).find(params[:id])
    @outcomes = @processing_run.outcomes.order(:started_at)
    @outcomes_by_type = @outcomes.group_by(&:operation_type)

    # Build timeline for visualization
    @timeline = @outcomes.map do |o|
      {
        time: o.started_at,
        type: o.operation_type,
        outcome: o.outcome,
        duration_ms: o.duration_ms,
        record: o.content_source || o.content_media,
        error: o.outcome != "success" ? o.error_message : nil
      }
    end
  end

  def stats
    @stats = ProcessingOutcome.all_stats(since: 7.days.ago)
    @total_runs_7d = ProcessingRun.where("started_at > ?", 7.days.ago).count
    @avg_duration_7d = ProcessingRun.where("started_at > ?", 7.days.ago)
                                    .where.not(duration_ms: nil)
                                    .average(:duration_ms)&.round(1)
  end
end
