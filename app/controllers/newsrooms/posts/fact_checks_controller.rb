module Newsrooms
  module Posts
    class FactChecksController < Newsrooms::BaseController
      include GenerationStalenessDetector
      include PostStaleJobDetection

      permit roles: [:author, :editor, :admin]
      before_action :set_post

      def create
        body = @post.structured_content&.dig("body")

        if body.blank?
          respond_to do |format|
            format.json { render json: { error: "Post has no body to fact-check" }, status: :unprocessable_entity }
            format.html { redirect_to edit_newsrooms_post_path(@newsroom, @post), alert: "Post has no body to fact-check" }
          end
          return
        end

        clear_stale_async_job!(@post)

        previous_status = @post.generation_status
        @post.update!(
          generation_status: "fact_checking",
          async_job_type: "fact_checking",
          async_job_started_at: Time.current
        )

        begin
          FactCheckJob.perform_later(@post.id, previous_status: previous_status)
        rescue StandardError
          # Compensating rollback if enqueue fails — re-raise so the caller sees the error.
          @post.update!(generation_status: previous_status, async_job_type: nil, async_job_started_at: nil)
          raise
        end

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_to newsrooms_post_fact_check_path(@newsroom, @post), notice: "Fact-check started" }
        end
      end

      def show
        @fact_check = @post.structured_content&.dig("fact_check") || {}
      end

      def update
        decisions = params[:decisions]&.to_unsafe_h || {}
        result = FactCheckApplyService.new(@post, decisions: decisions, user: current_user).apply

        total_attempted = result.applied_count + result.skipped_count
        notice = if total_attempted == 0
          "Fact-check reviewed (no corrections accepted)"
        elsif result.skipped_count == 0
          "#{result.applied_count} fact-check correction(s) applied"
        else
          "Applied #{result.applied_count} of #{total_attempted} corrections (#{result.skipped_count} skipped)"
        end

        redirect_to newsrooms_post_fact_check_path(@newsroom, @post), notice: notice
      end
    end
  end
end
