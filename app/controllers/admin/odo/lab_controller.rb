# frozen_string_literal: true

module Admin
  module Odo
    class LabController < BaseController
      def show
        @voices = WritingVoice.active.includes(:user).order(:name)
        @contexts = WritingContext.ordered
        @recent_runs = VoiceLabRun.recent.limit(50).includes(:writing_voice, :writing_context)
        @target_users = User.where(admin: true).order(:name).limit(50)
        @selected_run = VoiceLabRun.find_by(id: params[:run_id]) if params[:run_id]
        @selected_run ||= VoiceLabRun.find_by(id: params[:active_run]) if params[:active_run]
        @session_cost = @recent_runs.sum { |r|
          gen_cost = (r.estimated_cost || 0).to_f
          eval_cost = (r.scores&.dig("auto_eval", "cost") || 0).to_f
          gen_cost + eval_cost
        }
        @prefill_voice_id = params[:voice_id]

        # Voice score trends for empty state (last 10 eval runs per voice)
        unless @selected_run
          @voice_trends = VoiceLabRun.where(run_type: "eval", status: "completed")
            .where.not(scores: nil)
            .includes(:writing_voice)
            .order(created_at: :desc)
            .limit(100)
            .group_by(&:writing_voice)
            .transform_values { |runs| runs.first(10).reverse }
        end
      end

      def generate
        voice = WritingVoice.active.find(params[:voice_id])
        context = params[:context_id].present? ? WritingContext.find(params[:context_id]) : nil

        run = VoiceLabRun.create!(
          user: current_user,
          writing_voice: voice,
          writing_context: context,
          run_type: "sample",
          channel: params[:channel].presence || "post",
          model_tier: params[:model_tier] || "standard",
          concept: params[:concept],
          target_user_id: params[:target_user_id].presence,
          status: "pending"
        )

        VoiceLabGenerationJob.perform_later(run.id)
        redirect_to admin_odo_lab_path(run_id: run.id)
      end

      def run_eval
        voice = WritingVoice.active.find(params[:voice_id])
        eval_suite = params[:eval_suite] || "post_generation"
        eval_tier = params[:eval_tier] || "quick"

        run = VoiceLabRun.create!(
          user: current_user,
          writing_voice: voice,
          run_type: "eval",
          eval_suite: eval_suite,
          eval_tier: eval_tier,
          eval_label: "voice_lab_#{SecureRandom.hex(4)}",
          model_tier: eval_tier == "quick" ? "standard" : "full",
          status: "pending"
        )

        VoiceEvalJob.perform_later(run.id)
        redirect_to admin_odo_lab_path(run_id: run.id)
      end

      def auto_eval
        run = VoiceLabRun.find(params[:run_id])
        VoiceLabAutoEvalJob.perform_later(run.id)
        render json: { status: "queued", run_id: run.id }
      end

      def runs_list
        runs = VoiceLabRun.recent.limit(50).includes(:writing_voice, :writing_context)
        render json: runs.map { |r|
          {
            id: r.id,
            run_type: r.run_type,
            status: r.status,
            voice_name: r.writing_voice&.name,
            channel: r.channel,
            concept: r.concept&.truncate(60),
            eval_suite: r.eval_suite,
            eval_tier: r.eval_tier,
            estimated_cost: r.estimated_cost,
            scores: r.scores,
            created_at: r.created_at.iso8601
          }
        }
      end

      def run_log
        run = VoiceLabRun.find(params[:run_id])
        offset = [(params[:offset] || 0).to_i, 0].max

        # Find the output file written by VoiceEvalJob (or VoiceLabGenerationJob)
        log_path = Dir.glob(Rails.root.join("tmp", "eval_output_#{run.id}_*.log")).first
        log_path ||= Dir.glob(Rails.root.join("tmp", "gen_output_#{run.id}_*.log")).first

        if log_path && File.exist?(log_path)
          size = File.size(log_path)
          content = if offset < size
            File.read(log_path, size - offset, offset)
          else
            ""
          end
          render json: { content: content, offset: size, done: !run.in_progress? }
        else
          render json: { content: "", offset: 0, done: !run.in_progress? }
        end
      end

      def run_status
        run = VoiceLabRun.find(params[:run_id])
        tier = run.tier_config || {}
        eval_tier = run.eval_tier_config

        render json: {
          id: run.id,
          status: run.status,
          run_type: run.run_type,
          channel: run.channel,
          voice_name: run.writing_voice&.name,
          context_name: run.writing_context&.name,
          model_tier: run.model_tier,
          model_tier_label: tier[:label],
          model_name: tier[:model],
          est_seconds: tier[:est_seconds],
          est_cost_tier: tier[:est_cost],
          eval_suite: run.eval_suite,
          eval_tier: run.eval_tier,
          eval_tier_label: eval_tier&.dig(:label),
          est_minutes: eval_tier&.dig(:est_minutes),
          est_cost_eval: eval_tier&.dig(:est_cost),
          concept: run.concept&.truncate(120),
          output_title: run.output_title,
          output_body: run.output_body,
          scores: run.scores,
          generation_time_ms: run.generation_time_ms,
          token_count: run.token_count,
          estimated_cost: run.estimated_cost,
          model_id: run.model_id,
          error_message: run.error_message,
          generation_response: run.try(:generation_response)&.last(50_000),
          started_at: run.started_at&.iso8601,
          completed_at: run.completed_at&.iso8601
        }
      end
    end
  end
end
