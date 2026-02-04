class Admin::ProcessingRunsController < Admin::BaseController
  def index
    runs = ProcessingRun.includes(:post, :content_bundle, x_post: :post)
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
    @processing_run = ProcessingRun.includes(:post, :content_bundle, x_post: :post).find(params[:id])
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

  def retry
    run = ProcessingRun.find(params[:id])

    unless %w[failed timeout].include?(run.status)
      redirect_back fallback_location: admin_processing_runs_path, alert: "Can only retry failed or timed out runs"
      return
    end

    case run.job_type
    when "ProcessJob"
      if run.x_post
        xpost = run.x_post

        # Reset XPost state so ProcessJob actually re-processes
        # For timeout/failed runs, we want to retry the parallel I/O and generation
        if xpost.processing_step.in?(%w[complete generating])
          # Check if post has empty content (degraded generation)
          post = xpost.post
          if post && post.content.blank?
            # Delete the empty post so it can be regenerated
            post.destroy!
            xpost.update!(
              processing_step: :bundle_ready,
              post_id: nil,
              post_generated_at: nil,
              degraded_reason: nil,
              degraded_details: nil
            )
          else
            # Post has content - reset to re-run parallel I/O for pending items
            xpost.update!(
              processing_step: :parallel_io,
              degraded_reason: nil,
              degraded_details: nil
            )
          end
        end

        concurrency_key = xpost.conversation_id || xpost.tweet_id
        ProcessJob.perform_later(xpost.id, concurrency_key, { verbose: true })
        redirect_back fallback_location: admin_processing_runs_path, notice: "Re-queued ProcessJob for XPost ##{run.x_post_id} (reset to #{xpost.reload.processing_step})"
      else
        redirect_back fallback_location: admin_processing_runs_path, alert: "No XPost associated with this run"
      end
    when "PostReingestJob"
      if run.post
        PostReingestJob.perform_later(run.post.id)
        redirect_back fallback_location: admin_processing_runs_path, notice: "Re-queued PostReingestJob for Post ##{run.post_id}"
      else
        redirect_back fallback_location: admin_processing_runs_path, alert: "No Post associated with this run"
      end
    else
      redirect_back fallback_location: admin_processing_runs_path, alert: "Unknown job type: #{run.job_type}"
    end
  end

  def reingest
    run = ProcessingRun.find(params[:id])
    post = run.post || run.x_post&.post

    unless post
      redirect_back fallback_location: admin_processing_runs_path, alert: "No post associated with this run"
      return
    end

    PostReingestJob.perform_later(post.id)
    redirect_back fallback_location: admin_processing_runs_path, notice: "Reingest queued for Post ##{post.id}"
  end
end
