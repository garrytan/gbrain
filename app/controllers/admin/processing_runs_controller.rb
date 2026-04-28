class Admin::ProcessingRunsController < Admin::BaseController
  # GL-scoped during the per-newsroom transition. Pipeline state surfaced here
  # comes from XPostIngestion's GL row; per-newsroom UI is V2 work.
  #
  # No permit declaration on purpose — Authorizable's default-deny treats this
  # as super-admin-only. The retry / retry_all_failed actions hardcode
  # `newsroom = Newsroom.default` and would otherwise let an RA newsroom admin
  # mutate GL pipeline state from the RA hostname. Only super-admins
  # (current_user.admin?) operate these views.

  def index
    runs = ProcessingRun.includes(:user, :post, :content_bundle, x_post: :post)
                        .order(started_at: :desc)

    # Filter by status
    if params[:status].present?
      runs = runs.where(status: params[:status])
    end

    # Filter by job type
    if params[:job_type].present?
      runs = runs.where(job_type: params[:job_type])
    end

    # Filter by time range
    case params[:range]
    when "1h" then runs = runs.where("started_at > ?", 1.hour.ago)
    when "24h" then runs = runs.where("started_at > ?", 24.hours.ago)
    when "7d" then runs = runs.where("started_at > ?", 7.days.ago)
    else
      runs = runs.where("started_at > ?", 24.hours.ago) # default to 24h
    end

    @pagy, @processing_runs = pagy(runs, limit: 50)

    # Stats for sidebar
    @status_counts = ProcessingRun.where("started_at > ?", 24.hours.ago).group(:status).count
    @total_24h = @status_counts.values.sum
    @success_rate = @total_24h.positive? ? ((@status_counts["complete"] || 0).to_f / @total_24h * 100).round(1) : 0
  end

  def show
    @processing_run = ProcessingRun.includes(:user, :post, :content_bundle, x_post: :post).find(params[:id])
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
        # Admin is GL-scoped during the per-newsroom transition. Pipeline state
        # lives on XPostIngestion, one row per (xpost, newsroom). The legacy
        # XPost.processing_step / content_bundle_id columns are no longer
        # written by ProcessJob — we operate on the GL ingestion row directly.
        newsroom = Newsroom.default
        ingestion = xpost.ingestions.find_or_create_by!(newsroom: newsroom)
        bundle = ingestion.content_bundle
        reset_details = []

        # Reset failed ContentMedia so they can be re-processed
        if bundle
          # Get all source IDs including root and all bundle items
          all_source_ids = [bundle.root_content_source_id] + bundle.content_sources.pluck(:id)
          all_source_ids = all_source_ids.compact.uniq

          failed_media = ContentMedia.where(content_source_id: all_source_ids)
            .where(processing_status: :error)

          if failed_media.any?
            failed_media.update_all(
              processing_status: "pending",
              last_error: nil,
              error_count: 0,
              ocr_completed_at: nil
            )
            reset_details << "#{failed_media.count} failed media"
          end

          # Reset failed ContentSources (articles, PDFs, YouTube)
          failed_sources = ContentSource.where(id: all_source_ids).where(crawl_status: :crawl_error)
          if failed_sources.any?
            failed_sources.update_all(
              crawl_status: "crawl_pending",
              last_error: nil,
              error_count: 0
            )
            reset_details << "#{failed_sources.count} failed sources"
          end

          # Reset bundle completeness so it re-checks
          bundle.update!(completeness_status: :completeness_pending) unless bundle.completeness_completeness_pending?
        end

        # Reset processing step to re-run from parallel I/O. Handles any step
        # that failed after ingestion. The legacy XPost columns are dead;
        # XPostIngestion is the canonical state.
        if ingestion.processing_step.in?(%w[parallel_io checking_completeness bundle_ready evaluating worthy generating complete failed])
          ingestion.update!(
            processing_step: :parallel_io,
            processing_error: nil,
            degraded_reason: nil,
            degraded_details: nil
          )
          reset_details << "ingestion reset to parallel_io"
        end

        # Concurrency key is per-newsroom (matches XIngestionJob fan-out).
        concurrency_key = "#{newsroom.id}:#{xpost.conversation_id || xpost.tweet_id}"
        ProcessJob.perform_later(xpost.id, concurrency_key, { verbose: true, newsroom_id: newsroom.id })

        notice = "Re-queued ProcessJob for XPost ##{xpost.id}"
        notice += " (#{reset_details.join(', ')})" if reset_details.any?
        redirect_back fallback_location: admin_processing_runs_path, notice: notice
      else
        redirect_back fallback_location: admin_processing_runs_path, alert: "No XPost associated with this run"
      end
    when "PostReingestJob"
      if run.post
        PostReingestJob.perform_later(run.post.id, thinking_mode: run.metadata&.dig("thinking_mode") || "standard")
        redirect_back fallback_location: admin_processing_runs_path, notice: "Re-queued PostReingestJob for Post ##{run.post_id}"
      else
        redirect_back fallback_location: admin_processing_runs_path, alert: "No Post associated with this run"
      end
    when "ApplicantScreeningJob"
      if run.user
        ApplicantScreeningJob.perform_now(run.user_id)
        redirect_back fallback_location: admin_processing_runs_path,
                      notice: "Re-ran screening for User ##{run.user_id}"
      else
        redirect_back fallback_location: admin_processing_runs_path,
                      alert: "No User associated with this run"
      end
    else
      redirect_back fallback_location: admin_processing_runs_path, alert: "Unknown job type: #{run.job_type}"
    end
  end

  def retry_all_failed
    retryable = ProcessingRun.where(status: %w[failed timeout])
                             .where("started_at > ?", 7.days.ago)

    count = 0
    skipped = 0

    retryable.find_each do |run|
      case run.job_type
      when "ProcessJob"
        next unless run.x_post
        xpost = run.x_post
        # Admin GL-only: operate on the GL ingestion row (see #retry).
        newsroom = Newsroom.default
        ingestion = xpost.ingestions.find_or_create_by!(newsroom: newsroom)
        bundle = ingestion.content_bundle

        if bundle
          all_source_ids = [bundle.root_content_source_id] + bundle.content_sources.pluck(:id)
          all_source_ids = all_source_ids.compact.uniq

          ContentMedia.where(content_source_id: all_source_ids, processing_status: :error)
                      .update_all(processing_status: "pending", last_error: nil, error_count: 0, ocr_completed_at: nil)

          ContentSource.where(id: all_source_ids, crawl_status: :crawl_error)
                       .update_all(crawl_status: "crawl_pending", last_error: nil, error_count: 0)

          bundle.update!(completeness_status: :completeness_pending) unless bundle.completeness_completeness_pending?
        end

        if ingestion.processing_step.in?(%w[parallel_io checking_completeness bundle_ready evaluating worthy generating complete failed])
          ingestion.update!(processing_step: :parallel_io, processing_error: nil, degraded_reason: nil, degraded_details: nil)
        end

        concurrency_key = "#{newsroom.id}:#{xpost.conversation_id || xpost.tweet_id}"
        ProcessJob.perform_later(xpost.id, concurrency_key, { verbose: true, newsroom_id: newsroom.id })
        count += 1

      when "PostReingestJob"
        if run.post
          PostReingestJob.perform_later(run.post.id, thinking_mode: run.metadata&.dig("thinking_mode") || "standard")
          count += 1
        else
          skipped += 1
        end

      else
        skipped += 1
      end
    end

    notice = "Queued #{count} failed runs for retry"
    notice += " (#{skipped} skipped)" if skipped > 0
    redirect_back fallback_location: admin_processing_runs_path, notice: notice
  end

  def reingest
    run = ProcessingRun.find(params[:id])
    post = run.post || run.x_post&.post

    unless post
      redirect_back fallback_location: admin_processing_runs_path, alert: "No post associated with this run"
      return
    end

    PostReingestJob.perform_later(post.id, thinking_mode: PostReingestJob.thinking_mode_for(post))
    redirect_back fallback_location: admin_processing_runs_path, notice: "Reingest queued for Post ##{post.id}"
  end
end
